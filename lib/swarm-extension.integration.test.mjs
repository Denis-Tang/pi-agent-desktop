import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const execFileAsync = promisify(execFile);
const agentDir = await mkdtemp(join(tmpdir(), "pi-web-swarm-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const {
  SWARM_BOARD_TOOL_NAME,
  SWARM_TOOL_NAME,
  createLocalSwarmController,
} = await jiti.import("./local-swarm.ts");
const {
  SWARM_EXTENSION_PATH,
  SWARM_STATUS_MESSAGE_TYPE,
  SWARM_WIDGET_KEY,
  createSwarmExtension,
  preferUserSwarmExtension,
  reconstructSwarmBranchState,
} = await jiti.import("./swarm-extension.ts");

test.after(() => rm(agentDir, { recursive: true, force: true }));

const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 20));

async function waitFor(condition, limit = 300) {
  for (let i = 0; i < limit && !condition(); i += 1) await nextTurn();
}

async function initTempGitRepo(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-swarm-repo-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(`${dir}-worktrees`, { recursive: true, force: true }));
  await execFileAsync("git", ["-C", dir, "init", "-b", "main"]);
  await execFileAsync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  await execFileAsync("git", ["-C", dir, "config", "user.name", "Test User"]);
  await writeFile(join(dir, "README.md"), "# Temp repo\n", "utf8");
  await execFileAsync("git", ["-C", dir, "add", "README.md"]);
  await execFileAsync("git", ["-C", dir, "commit", "-m", "initial commit"]);
  return dir;
}

async function startSwarmSession(t, cwd) {
  const sessions = new Map();
  const childWrappers = [];
  const faux = fauxProvider({
    models: [
      { id: "faux-coordinator" },
      { id: "faux-worker" },
    ],
  });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);

  const controller = createLocalSwarmController({
    getSession: (id) => sessions.get(id),
    registerSession: (inner, options) => {
      const childWrapper = new AgentSessionWrapper(inner, {
        suppressCompletionNotifications: options?.suppressCompletionNotifications ?? true,
      });
      childWrapper.start();
      sessions.set(inner.sessionId, childWrapper);
      childWrappers.push(childWrapper);
      return childWrapper;
    },
    invalidateSessionList: () => {},
  });

  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [createSwarmExtension({ controller })],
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
    model: faux.getModel("faux-coordinator"),
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    resourceLoader,
  });

  const events = [];
  const wrapper = new AgentSessionWrapper(session);
  sessions.set(session.sessionId, wrapper);
  t.after(async () => {
    await controller.stopSwarm(session.sessionId);
    for (const child of childWrappers) child.destroy();
    wrapper.destroy();
  });
  wrapper.start();
  wrapper.onEvent((event) => events.push(event));
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();

  const settledCount = () => events.filter((event) => event.type === "agent_settled").length;
  const waitSettled = async (expectedCount) => {
    await waitFor(() => settledCount() >= expectedCount && !wrapper.isRunning());
    await nextTurn();
  };
  const widgetLines = () =>
    wrapper.getExtensionWidgets().find((widget) => widget.key === SWARM_WIDGET_KEY)?.lines ?? null;

  return {
    faux,
    session,
    wrapper,
    controller,
    events,
    waitSettled,
    widgetLines,
    childWrappers,
  };
}

test("/swarm keeps tools inactive by default, exposes commands, and strips bare status cards from LLM context", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-swarm-plain-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const ctx = await startSwarmSession(t, cwd);

  // Idle session has no swarm tools active and no widget.
  assert.equal(ctx.session.getActiveToolNames().includes(SWARM_TOOL_NAME), false);
  assert.equal(ctx.session.getActiveToolNames().includes(SWARM_BOARD_TOOL_NAME), false);
  assert.equal(ctx.widgetLines(), null);

  // Command completion exposes /swarm and /swarm-stop.
  const commandsResult = await ctx.wrapper.send({ type: "get_commands" });
  const commandNames = (commandsResult?.commands ?? []).map((cmd) => cmd.name);
  assert.equal(commandNames.includes("swarm"), true);
  assert.equal(commandNames.includes("swarm-stop"), true);

  // Bare /swarm posts a display status card without running a turn.
  await ctx.wrapper.send({ type: "prompt", message: "/swarm" });
  await nextTurn();
  assert.equal(ctx.events.filter((e) => e.type === "agent_start").length, 0);
  assert.equal(
    ctx.session.sessionManager.getBranch().some(
      (entry) => entry.type === "custom_message" && entry.customType === SWARM_STATUS_MESSAGE_TYPE,
    ),
    true,
  );

  // Regular prompt neither receives swarm prompt section nor leaked status card.
  let capturedSystem = "";
  let capturedMessages = [];
  ctx.faux.setResponses([
    (context) => {
      capturedSystem = getCurrentSystemPrompt(context.messages) ?? "";
      capturedMessages = context.messages;
      return fauxAssistantMessage([fauxText("Plain chat answer.")]);
    },
  ]);
  await ctx.wrapper.send({ type: "prompt", message: "Hello" });
  await ctx.waitSettled(1);
  assert.doesNotMatch(capturedSystem, /local multi-agent swarm/);
  assert.equal(
    capturedMessages.some((msg) => typeof msg.content === "string" && msg.content.includes("No active local swarm")),
    false,
  );
});

test("/swarm runs real local Pi workers in inherit and share git worktrees, coordinates via board, wakes coordinator, and cleans up on kill and /swarm-stop", async (t) => {
  const repoDir = await initTempGitRepo(t);
  const ctx = await startSwarmSession(t, repoDir);

  let coordinatorTurn = 0;
  let authorTurn = 0;
  let verifierTurn = 0;
  let authorWorktreePath = "";
  let coordinatorSawSystemPrompt = false;

  // Dispatch faux responses by inspecting each request's system prompt (coordinator vs worker).
  ctx.faux.setResponses([
    (context) => {
      const system = getCurrentSystemPrompt(context.messages) ?? "";

      // Worker: @author
      if (system.includes('You are swarm worker "@author"')) {
        authorTurn += 1;
        if (authorTurn === 1) {
          return fauxAssistantMessage([
            fauxToolCall(SWARM_BOARD_TOOL_NAME, {
              message: "@verifier Ready for review in my share worktree.",
            }),
          ], { stopReason: "toolUse" });
        }
        return fauxAssistantMessage([fauxText("Author work posted.")]);
      }

      // Worker: @verifier
      if (system.includes('You are swarm worker "@verifier"')) {
        verifierTurn += 1;
        if (verifierTurn === 1) {
          return fauxAssistantMessage([
            fauxToolCall(SWARM_BOARD_TOOL_NAME, {
              message: "@coordinator Verification passed on all checks.",
            }),
          ], { stopReason: "toolUse" });
        }
        return fauxAssistantMessage([fauxText("Verifier done.")]);
      }

      // Coordinator turns:
      coordinatorTurn += 1;
      if (system.includes("local multi-agent swarm")) coordinatorSawSystemPrompt = true;

      if (coordinatorTurn === 1) {
        return fauxAssistantMessage([
          fauxToolCall(SWARM_TOOL_NAME, { action: "title", title: "Local Demo Swarm" }),
          fauxToolCall(SWARM_TOOL_NAME, {
            action: "add",
            name: "verifier",
            brief: "Wait for author and verify changes.",
            workspace: "inherit",
            model: "faux-worker",
          }),
          fauxToolCall(SWARM_TOOL_NAME, {
            action: "add",
            name: "author",
            brief: "Implement feature in an isolated worktree.",
            workspace: "share",
            model: "faux-worker",
          }),
        ], { stopReason: "toolUse" });
      }
      if (coordinatorTurn === 2) {
        return fauxAssistantMessage([fauxText("Workers spawned; waiting for board report.")]);
      }
      if (coordinatorTurn === 3) {
        // Woken automatically by board notification from @verifier!
        return fauxAssistantMessage([
          fauxToolCall(SWARM_TOOL_NAME, { action: "kill", name: "author" }),
        ], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage([fauxText("Swarm completed and author worktree cleaned up.")]);
    },
  ].flatMap((fn) => Array.from({ length: 16 }, () => fn)));

  await ctx.wrapper.send({ type: "prompt", message: "/swarm Implement and verify feature in parallel" });

  // Wait for coordinator to spawn workers, get woken by @verifier, kill @author, and settle.
  await waitFor(() => {
    const snap = ctx.controller.getSnapshot(ctx.session.sessionId);
    const author = snap?.members.find((m) => m.name === "author");
    if (author?.cwd && author.cwd !== repoDir) authorWorktreePath = author.cwd;
    return author?.state === "killed" && !ctx.wrapper.isRunning() && coordinatorTurn >= 4;
  }, 500);

  assert.equal(coordinatorSawSystemPrompt, true);
  const snap = ctx.controller.getSnapshot(ctx.session.sessionId);
  assert.ok(snap);
  assert.equal(snap.title, "Local Demo Swarm");
  assert.equal(snap.members.find((m) => m.name === "author")?.state, "killed");
  assert.equal(snap.members.find((m) => m.name === "verifier")?.state, "waiting");
  assert.equal(snap.members.find((m) => m.name === "verifier")?.model, "faux/faux-worker");
  assert.ok(authorWorktreePath && authorWorktreePath !== repoDir, "author should have run in an isolated share worktree");
  assert.equal(existsSync(authorWorktreePath), false, "killing author must remove its temporary share worktree");
  assert.match(ctx.widgetLines()?.[0] ?? "", /Swarm: Local Demo Swarm/);

  // /swarm-stop cleans up remaining workers, clears widget, and deactivates tools.
  await ctx.wrapper.send({ type: "prompt", message: "/swarm-stop" });
  await nextTurn();
  assert.equal(ctx.controller.getSwarm(ctx.session.sessionId), undefined);
  assert.equal(reconstructSwarmBranchState(ctx.session.sessionManager.getBranch()).active, false);
  assert.equal(ctx.session.getActiveToolNames().includes(SWARM_TOOL_NAME), false);
  assert.equal(ctx.session.getActiveToolNames().includes(SWARM_BOARD_TOOL_NAME), false);
  assert.equal(ctx.widgetLines(), null);
});

test("closing the coordinator removes its share worktree and Git registration", async (t) => {
  const repoDir = await initTempGitRepo(t);
  const ctx = await startSwarmSession(t, repoDir);
  const sessionId = ctx.session.sessionId;
  ctx.faux.setResponses([fauxAssistantMessage([fauxText("Share worker ready.")])]);
  const swarm = ctx.controller.ensureSwarm(sessionId);
  const result = await swarm.executeSwarmAction("coordinator", "add-before-shutdown", {
    action: "add",
    name: "author",
    brief: "Work in the isolated checkout.",
    workspace: "share",
  });
  assert.equal(result.isError, undefined, result.details.error);
  const { cwd, branch } = result.details.spawned[0];
  assert.ok(branch);
  assert.notEqual(cwd, repoDir);
  assert.equal(existsSync(cwd), true);
  await waitFor(() => !swarm.hasWorkingWorkers());

  await ctx.wrapper.shutdown();

  assert.equal(ctx.wrapper.isAlive(), false);
  assert.equal(ctx.controller.getSwarm(sessionId), undefined);
  assert.equal(ctx.childWrappers[0].isAlive(), false);
  assert.equal(existsSync(cwd), false, "closing the coordinator must remove its temporary share worktree");
  const { stdout } = await execFileAsync("git", ["-C", repoDir, "worktree", "list", "--porcelain"], { windowsHide: true });
  assert.equal(stdout.split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
});

test("preferUserSwarmExtension lets a user-installed /swarm extension replace the built-in cleanly", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-swarm-override-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const settingsManager = SettingsManager.inMemory();
  const controller = createLocalSwarmController({
    getSession: () => undefined,
    registerSession: () => {},
    invalidateSessionList: () => {},
  });
  const userSwarmExtension = {
    name: "user-custom-swarm",
    factory: (pi) => {
      pi.registerCommand("swarm", {
        description: "User custom swarm",
        handler: async () => {},
      });
    },
  };
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [createSwarmExtension({ controller }), userSwarmExtension],
    extensionsOverride: preferUserSwarmExtension,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const loaded = resourceLoader.getExtensions();
  assert.equal(loaded.errors.length, 0);
  assert.equal(loaded.extensions.some((ext) => ext.path === SWARM_EXTENSION_PATH), false);
  assert.equal(loaded.extensions.some((ext) => ext.commands.get("swarm")?.description === "User custom swarm"), true);
});
