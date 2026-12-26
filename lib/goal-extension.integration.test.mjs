import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { contentText, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const agentDir = await mkdtemp(join(tmpdir(), "pi-web-goal-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const {
  CANCEL_GOAL_TOOL_NAME,
  COMPLETE_GOAL_TOOL_NAME,
  GOAL_EXTENSION_PATH,
  GOAL_REMINDER_MESSAGE_TYPE,
  GOAL_STATUS_MESSAGE_TYPE,
  GOAL_WIDGET_KEY,
  createGoalExtension,
  preferUserGoalExtension,
  reconstructGoalState,
} = await jiti.import("./goal-extension.ts");

test.after(() => rm(agentDir, { recursive: true, force: true }));

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(condition, limit = 400) {
  for (let i = 0; i < limit && !condition(); i += 1) await nextTurn();
}

async function startGoalSession(t, { extensions = [], ...options } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-goal-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  let currentTime = 1_000_000;
  let helpersPending = false;
  const faux = fauxProvider({ models: [{ id: "faux-goal" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [
      ...extensions,
      createGoalExtension({
        now: () => currentTime,
        hasPendingHelpers: () => helpersPending,
        ...options,
      }),
    ],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel("faux-goal"),
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    resourceLoader,
  });
  const events = [];
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.onEvent((event) => events.push(event));
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();

  const settledCount = () => events.filter((event) => event.type === "agent_settled").length;
  const waitSettled = async (expectedCount) => {
    await waitFor(() => settledCount() === expectedCount && !wrapper.isRunning());
    await nextTurn();
  };
  const widgetLines = () =>
    wrapper.getExtensionWidgets().find((widget) => widget.key === GOAL_WIDGET_KEY)?.lines ?? null;

  return {
    faux,
    session,
    wrapper,
    events,
    waitSettled,
    widgetLines,
    advanceTime: (ms) => { currentTime += ms; },
    setHelpersPending: (value) => { helpersPending = value; },
  };
}

test("/goal intercepts premature stops without dropping earlier boundary entries and settles after complete_goal", async (t) => {
  const marker = "fixture:earlier-settle-entry";
  const ctx = await startGoalSession(t, {
    extensions: [{
      name: "earlier-settle-handler",
      factory: (pi) => {
        pi.on("agent_before_settle", (event, extensionCtx) => {
          if (extensionCtx.sessionManager.getBranch().some((entry) => entry.customType === marker)) return;
          return { entries: [...event.entries, { type: "custom", customType: marker }] };
        });
      },
    }],
  });

  // Idle session has no goal tools active and no active widget.
  assert.equal(ctx.session.getActiveToolNames().includes(COMPLETE_GOAL_TOOL_NAME), false);
  assert.equal(ctx.session.getActiveToolNames().includes(CANCEL_GOAL_TOOL_NAME), false);
  assert.equal(ctx.widgetLines(), null);

  // Turn 1: model tries to stop prematurely without calling complete_goal.
  // Turn 2 (after goal stop hook): model calls complete_goal with concrete evidence.
  // Turn 3: model gives its final summary and settles cleanly.
  ctx.faux.setResponses([
    fauxAssistantMessage([fauxText("I made some progress and will pause here.")]),
    fauxAssistantMessage([
      fauxToolCall(COMPLETE_GOAL_TOOL_NAME, {
        summary: "Migrated auth and verified all tests",
        evidence: ["Edited lib/auth.ts", "npm test: 42 passed, 0 failed"],
      }),
    ]),
    fauxAssistantMessage([fauxText("All deliverables are verified complete.")]),
  ]);

  await ctx.wrapper.send({ type: "prompt", message: "/goal Migrate auth and verify all tests pass" });
  ctx.advanceTime(65_000);
  await ctx.waitSettled(1);

  // Stop hook intercepted once and injected a hidden reminder with the original objective.
  const branch = ctx.session.sessionManager.getBranch();
  const markerIndex = branch.findIndex((entry) => entry.customType === marker);
  const reminderIndex = branch.findIndex((entry) => entry.customType === GOAL_REMINDER_MESSAGE_TYPE);
  assert.ok(markerIndex >= 0 && markerIndex < reminderIndex, "earlier boundary draft must survive before the reminder");
  const reminders = branch.filter((entry) => entry.type === "custom_message" && entry.customType === GOAL_REMINDER_MESSAGE_TYPE);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].display, false);
  assert.match(reminders[0].content, /continuation #1/);
  assert.match(reminders[0].content, /Migrate auth and verify all tests pass/);

  // Goal ended completed, tools deactivated, and widget cleared.
  const goalState = reconstructGoalState(branch);
  assert.equal(goalState.active, null);
  assert.equal(goalState.history.length, 1);
  assert.equal(goalState.history[0].status, "completed");
  assert.equal(goalState.history[0].continuations, 1);
  assert.deepEqual(goalState.history[0].evidence, ["Edited lib/auth.ts", "npm test: 42 passed, 0 failed"]);
  assert.equal(ctx.session.getActiveToolNames().includes(COMPLETE_GOAL_TOOL_NAME), false);
  assert.equal(ctx.session.getActiveToolNames().includes(CANCEL_GOAL_TOOL_NAME), false);
  assert.equal(ctx.widgetLines(), null);
});

test("/goal waits for pending background helpers without forcing premature continuation", async (t) => {
  const ctx = await startGoalSession(t);
  ctx.setHelpersPending(true);

  ctx.faux.setResponses([
    fauxAssistantMessage([fauxText("Spawned background helper; waiting for its result.")]),
  ]);

  await ctx.wrapper.send({ type: "prompt", message: "/goal Run full suite via background helper" });
  await ctx.waitSettled(1);

  // Goal remains active with 0 forced continuations, and widget indicates waiting for helpers.
  const goalState = reconstructGoalState(ctx.session.sessionManager.getBranch());
  assert.equal(goalState.active?.status, "active");
  assert.equal(goalState.active?.continuations, 0);
  assert.match(ctx.widgetLines()?.[0] ?? "", /waiting for helpers/);

  // Starting a new /goal cancels the previous active one.
  ctx.setHelpersPending(false);
  ctx.faux.setResponses([
    fauxAssistantMessage([fauxToolCall(CANCEL_GOAL_TOOL_NAME, { reason: "User asked to stop" })]),
    fauxAssistantMessage([fauxText("Stopped as requested.")]),
  ]);
  await ctx.wrapper.send({ type: "prompt", message: "/goal Second objective" });
  await ctx.waitSettled(2);

  const afterSecond = reconstructGoalState(ctx.session.sessionManager.getBranch());
  assert.equal(afterSecond.active, null);
  assert.equal(afterSecond.history.length, 2);
  assert.equal(afterSecond.history[0].status, "cancelled");
  assert.match(afterSecond.history[0].cancelReason ?? "", /Replaced by a new \/goal/);
  assert.equal(afterSecond.history[1].status, "cancelled");
  assert.equal(afterSecond.history[1].cancelReason, "User asked to stop");
  assert.equal(ctx.widgetLines(), null);
});

for (const tool of [COMPLETE_GOAL_TOOL_NAME, CANCEL_GOAL_TOOL_NAME]) {
  test(`/goal replacement during streaming rejects a stale ${tool} and refreshes the same run's context`, { timeout: 10_000 }, async (t) => {
    const ctx = await startGoalSession(t);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.after(() => release.resolve());
    const oldObjective = "Validate the alpha rollout";
    const newObjective = "Verify the beta migration";
    const oldParams = tool === COMPLETE_GOAL_TOOL_NAME
      ? { summary: "Finished alpha", evidence: ["Alpha tests passed"] }
      : { reason: "Alpha is blocked" };
    let oldRequest, newRequest, finalRequest, stateAfterStaleCall;
    ctx.faux.setResponses([
      fauxAssistantMessage([fauxText("I made progress on alpha.")]),
      async (context) => {
        oldRequest = context.messages;
        started.resolve();
        await release.promise;
        return fauxAssistantMessage([fauxToolCall(tool, oldParams)]);
      },
      (context) => {
        newRequest = context.messages;
        stateAfterStaleCall = reconstructGoalState(ctx.session.sessionManager.getBranch());
        return fauxAssistantMessage([fauxToolCall(COMPLETE_GOAL_TOOL_NAME, {
          summary: "Finished beta",
          evidence: ["Beta tests passed"],
        })]);
      },
      (context) => {
        finalRequest = context.messages;
        return fauxAssistantMessage([fauxText("Beta is complete.")]);
      },
    ]);

    const first = ctx.wrapper.send({ type: "prompt", message: `/goal ${oldObjective}` });
    await started.promise;
    try {
      await ctx.wrapper.send({ type: "prompt", message: `/goal ${newObjective}`, streamingBehavior: "steer" });
    } finally {
      release.resolve();
    }
    await first;
    await ctx.session.waitForIdle();

    assert.equal(stateAfterStaleCall?.active?.objective, newObjective, "the old tool call must not end the replacement goal");
    assert.equal(stateAfterStaleCall.history[0].cancelReason, "Replaced by a new /goal.");
    const staleResult = newRequest.find((message) => message.role === "toolResult" && message.toolName === tool);
    assert.equal(staleResult?.isError, true);
    const hasOldReminder = (messages) => messages.some((message) => message.role === "user"
      && contentText(message.content).includes(`Original goal request: ${oldObjective}`));
    assert.ok(getCurrentSystemPrompt(oldRequest).includes(`Active objective: ${oldObjective}`));
    assert.equal(hasOldReminder(oldRequest), true);
    assert.ok(getCurrentSystemPrompt(newRequest).includes(`Active objective: ${newObjective}`));
    assert.equal(newRequest.some((message) => message.role === "system" && message.sections?.goal?.includes(oldObjective)), false);
    assert.equal(hasOldReminder(newRequest), false);
    assert.doesNotMatch(getCurrentSystemPrompt(finalRequest), /Goal Mode/);

    const state = reconstructGoalState(ctx.session.sessionManager.getBranch());
    assert.equal(state.active, null);
    assert.equal(state.history[1].status, "completed");
    assert.deepEqual(state.history[1].evidence, ["Beta tests passed"]);
    assert.equal(ctx.events.filter((event) => event.type === "agent_settled").length, 1);
  });
}

test("/goal without arguments shows status without starting a run, and /goal-cancel clears an active goal", async (t) => {
  const ctx = await startGoalSession(t);

  // Bare /goal with no active goal: no model turn.
  await ctx.wrapper.send({ type: "prompt", message: "/goal" });
  await nextTurn();
  assert.equal(ctx.events.filter((event) => event.type === "agent_start").length, 0);

  // Start a goal with pending helpers so it stays active after turn 1, then cancel with /goal-cancel.
  ctx.setHelpersPending(true);
  ctx.faux.setResponses([fauxAssistantMessage([fauxText("Working...")])]);
  await ctx.wrapper.send({ type: "prompt", message: "/goal Long refactor" });
  await ctx.waitSettled(1);

  assert.equal(reconstructGoalState(ctx.session.sessionManager.getBranch()).active?.objective, "Long refactor");
  assert.equal(ctx.session.getActiveToolNames().includes(COMPLETE_GOAL_TOOL_NAME), true);

  await ctx.wrapper.send({ type: "prompt", message: "/goal-cancel" });
  await nextTurn();
  const state = reconstructGoalState(ctx.session.sessionManager.getBranch());
  assert.equal(state.active, null);
  assert.equal(state.history[0].status, "cancelled");
  assert.equal(ctx.session.getActiveToolNames().includes(COMPLETE_GOAL_TOOL_NAME), false);
  assert.equal(ctx.widgetLines(), null);
});

test("/goal injects system prompt section only while active, strips bare status cards from LLM context, and exposes commands", async (t) => {
  const ctx = await startGoalSession(t);

  // Command completion exposes /goal and /goal-cancel.
  const commandsResult = await ctx.wrapper.send({ type: "get_commands" });
  const commandNames = (commandsResult?.commands ?? []).map((cmd) => cmd.name);
  assert.equal(commandNames.includes("goal"), true);
  assert.equal(commandNames.includes("goal-cancel"), true);

  // Bare /goal inserts a display status card on the branch...
  await ctx.wrapper.send({ type: "prompt", message: "/goal" });
  await nextTurn();
  assert.equal(
    ctx.session.sessionManager.getBranch().some(
      (entry) => entry.type === "custom_message" && entry.customType === GOAL_STATUS_MESSAGE_TYPE,
    ),
    true,
  );

  // ...and the context hook filters it out before calling the model.
  const captured = [];
  ctx.faux.setResponses([
    (context) => {
      captured.push({
        system: getCurrentSystemPrompt(context.messages) ?? "",
        messages: context.messages,
      });
      return fauxAssistantMessage([
        fauxToolCall(COMPLETE_GOAL_TOOL_NAME, {
          summary: "Checked system prompt",
          evidence: ["Observed goal section active"],
        }),
      ]);
    },
    (context) => {
      captured.push({
        system: getCurrentSystemPrompt(context.messages) ?? "",
        messages: context.messages,
      });
      return fauxAssistantMessage([fauxText("Completed.")]);
    },
  ]);

  await ctx.wrapper.send({ type: "prompt", message: "/goal Verify system prompt injection" });
  await ctx.waitSettled(1);

  assert.match(captured[0].system, /Goal Mode \(`\/goal`\)/);
  assert.match(captured[0].system, /Verify system prompt injection/);
  const leakedStatus = captured[0].messages.some(
    (msg) => typeof msg.content === "string" && msg.content.includes("No active goal on this branch."),
  );
  assert.equal(leakedStatus, false);

  // Follow-up regular prompt after completion must NOT carry the goal system prompt section.
  let followUpSystem = "";
  ctx.faux.setResponses([
    (context) => {
      followUpSystem = getCurrentSystemPrompt(context.messages) ?? "";
      return fauxAssistantMessage([fauxText("Plain follow-up.")]);
    },
  ]);
  await ctx.wrapper.send({ type: "prompt", message: "Regular follow-up question" });
  await ctx.waitSettled(2);
  assert.doesNotMatch(followUpSystem, /Goal Mode \(`\/goal`\)/);
});

test("/goal stop hook does not auto-continue on error outcomes and respects session tree navigation", async (t) => {
  const ctx = await startGoalSession(t);

  // Record a root user message before starting a goal so we can navigate back to it later.
  ctx.faux.setResponses([fauxAssistantMessage([fauxText("Baseline reply.")])]);
  await ctx.wrapper.send({ type: "prompt", message: "Baseline message" });
  await ctx.waitSettled(1);
  const preGoalLeafId = ctx.session.sessionManager.getLeafId();
  assert.ok(preGoalLeafId);

  // Model errors out during a goal turn -> stop hook must NOT force continuation.
  ctx.faux.setResponses([
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "transient failure" }),
  ]);
  await ctx.wrapper.send({ type: "prompt", message: "/goal Handle errors gracefully" });
  await ctx.waitSettled(2);

  const afterError = reconstructGoalState(ctx.session.sessionManager.getBranch());
  assert.equal(afterError.active?.objective, "Handle errors gracefully");
  assert.equal(afterError.active?.continuations, 0);
  const errorLeafId = ctx.session.sessionManager.getLeafId();
  assert.ok(errorLeafId);

  // Navigating back before /goal clears active tools and widget.
  await ctx.session.navigateTree(preGoalLeafId, { summarize: false });
  assert.equal(ctx.session.getActiveToolNames().includes(COMPLETE_GOAL_TOOL_NAME), false);
  assert.equal(ctx.widgetLines(), null);

  // Navigating forward to the goal branch restores active tools and widget.
  await ctx.session.navigateTree(errorLeafId, { summarize: false });
  assert.equal(ctx.session.getActiveToolNames().includes(COMPLETE_GOAL_TOOL_NAME), true);
  assert.match(ctx.widgetLines()?.[1] ?? "", /Handle errors gracefully/);
});

test("preferUserGoalExtension lets a user-installed /goal extension take over without conflicts in DefaultResourceLoader", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-goal-override-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const settingsManager = SettingsManager.inMemory();
  const userGoalExtension = {
    name: "user-custom-goal",
    factory: (pi) => {
      pi.registerCommand("goal", {
        description: "User custom goal command",
        handler: async () => {},
      });
    },
  };
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [createGoalExtension(), userGoalExtension],
    extensionsOverride: preferUserGoalExtension,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const loaded = resourceLoader.getExtensions();
  assert.equal(loaded.errors.length, 0);
  assert.equal(loaded.extensions.some((ext) => ext.path === GOAL_EXTENSION_PATH), false);
  assert.equal(loaded.extensions.some((ext) => ext.commands.get("goal")?.description === "User custom goal command"), true);
});

test("/goal emits structured details on status & reminders and supports /goal-cancel while streaming", { timeout: 10_000 }, async (t) => {
  const updates = [];
  const ctx = await startGoalSession(t, {
    onStateChange: (goal) => { updates.push(goal); },
  });

  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());

  ctx.faux.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return fauxAssistantMessage([fauxText("Paused mid-task.")]);
    },
  ]);

  const run = ctx.wrapper.send({ type: "prompt", message: "/goal Long running goal to cancel mid-run" });
  await started.promise;

  // Bare /goal during an active goal records structured details (appended at turn end while streaming).
  await ctx.wrapper.send({ type: "prompt", message: "/goal", streamingBehavior: "steer" });

  // Clicking Cancel sends /goal-cancel with streamingBehavior: "steer" while streaming.
  try {
    await ctx.wrapper.send({ type: "prompt", message: "/goal-cancel", streamingBehavior: "steer" });
  } finally {
    release.resolve();
  }
  await run;
  await ctx.session.waitForIdle();

  const branch = ctx.session.sessionManager.getBranch();
  const statusEntry = branch.findLast(
    (entry) => entry.type === "custom_message" && entry.customType === GOAL_STATUS_MESSAGE_TYPE,
  );
  assert.equal(statusEntry?.details?.active?.objective, "Long running goal to cancel mid-run");
  assert.equal(Array.isArray(statusEntry?.details?.history), true);
  assert.equal(reconstructGoalState(branch).active, null);
  assert.equal(ctx.widgetLines(), null);
  assert.equal(updates.some((item) => item?.objective === "Long running goal to cancel mid-run"), true);
  assert.equal(updates[updates.length - 1], null);
  assert.equal(ctx.events.filter((event) => event.type === "agent_settled").length, 1);
});


