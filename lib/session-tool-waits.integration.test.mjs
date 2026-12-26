import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSessionFromServices, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { SessionToolWaits } = await jiti.import("./session-tool-waits.ts");
const { createProjectCommandBashExtension } = await jiti.import("./project-command-env.ts");

async function until(predicate) {
  const deadline = Date.now() + 6000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timeout: ${predicate}`);
    await delay(10);
  }
}

test("real SDK and Bash: steer answers before a blocked process exits; one report resumes the same idle session", { timeout: 20000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-shell-steer-"));
  const release = () => writeFile(join(cwd, "release"), "");
  const toolWaits = new SessionToolWaits();
  const faux = fauxProvider({ models: [{ id: "shell-steer" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settings = SettingsManager.inMemory();
  const services = await createAgentSessionServices({
    cwd, agentDir: cwd, modelRuntime, settingsManager: settings,
    resourceLoaderOptions: {
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [createProjectCommandBashExtension({ cwd, settings, background: toolWaits.shell })],
    },
  });
  const { session } = await createAgentSessionFromServices({
    services, sessionManager: SessionManager.create(cwd, join(cwd, "sessions")), model: faux.getModel("shell-steer"),
  });
  const pushed = [];
  const root = new AgentSessionWrapper(session, { toolWaits, onAgentRunComplete: id => pushed.push(id) });
  root.start();
  t.after(async () => {
    await release();
    await root.shutdown();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  const ends = [];
  root.onEvent(event => { if (event.type === "agent_settled") ends.push(event); });
  const contexts = [];
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "echo start >> started; until test -e release; do sleep 0.05; done; echo actual-completion", timeout: 15 })], { stopReason: "toolUse" }),
    context => { contexts.push(context.messages); return fauxAssistantMessage([fauxText("answer while running")]); },
    context => { contexts.push(context.messages); return fauxAssistantMessage([fauxText("finished")]); },
  ]);
  await root.send({ type: "prompt", message: "run the job" });
  await until(() => existsSync(join(cwd, "started")));
  await root.send({ type: "prompt", message: "new question", streamingBehavior: "steer" });
  await until(() => ends.length && !root.isRunning());
  assert.equal(contexts.length, 1);
  assert.match(JSON.stringify(contexts[0].at(-1)), /new question/);
  assert.equal(contexts[0].at(-2).role, "toolResult");
  assert.equal(contexts[0].at(-2).isError, false);
  assert.equal(ends[0].subagentsActive, true);
  assert.equal(root.hasShellWork, true);
  assert.equal(toolWaits.getYieldSignal().aborted, false);
  assert.deepEqual(pushed, []);
  // A terminal resumed this same file while the model was idle. Neither the next
  // user submission nor automatic completion may fork from the previous leaf.
  const terminal = SessionManager.open(root.sessionFile);
  terminal.appendMessage({ role: "user", content: "terminal before admission", timestamp: Date.now() });
  assert.equal(root.evictIfDiskAhead(), false);
  assert.equal(root.isAlive(), true);
  assert.equal(session.sessionManager.getLeafId(), terminal.getLeafId());
  const latest = terminal.appendMessage({ role: "assistant", ...fauxAssistantMessage([fauxText("terminal before delivery")]) });
  await release();
  await until(() => ends.length === 2 && !root.isRunning());
  assert.match(JSON.stringify(contexts[1].at(-1)), /actual-completion/);
  const reports = session.sessionManager.getEntries().filter(e => e.customType === "pi-web:shell-completion");
  assert.equal(reports.length, 1);
  assert.ok(session.sessionManager.getBranch().some(entry => entry.id === latest));
  assert.match(JSON.stringify(contexts[1]), /terminal before delivery/);
  assert.equal(root.hasShellWork, false);
  assert.deepEqual(pushed, [root.sessionId]);
});

test("a steer queued before tool start yields without cancelling or dispatching twice", async () => {
  const waits = new SessionToolWaits();
  const job = Promise.withResolvers();
  const reports = [];
  let calls = 0;
  let busy = true;
  waits.bind({ async sendCustomMessage(m) { reports.push(m.content); } }, () => !busy);
  const bash = waits.shell.wrap("bash", { async exec(_cmd, _cwd, { onData }) {
    calls++;
    await job.promise;
    onData(Buffer.from("shell-result"));
    return { exitCode: 0 };
  } });
  waits.setSteering(true);
  await assert.rejects(bash.exec("sleep 10", ".", { onData() {} }), /background/i);
  job.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(waits.active, true);
  assert.deepEqual(reports, []);
  busy = false;
  waits.scheduleDelivery();
  await until(() => reports.length === 1);
  assert.match(reports[0], /shell-result/);
  assert.equal(calls, 1);
  assert.equal(waits.active, false);
});

for (const stop of [false, true]) {
  test(`shell reports during async SDK settlement ${stop ? "are withdrawn on Stop" : "wait for agent_settled"}`, async t => {
    const waits = new SessionToolWaits();
    const reports = [];
    let emit;
    const root = new AgentSessionWrapper({
      sessionId: `shell-settle-${stop}`,
      sessionManager: { getCwd: tmpdir, getSessionName: () => "fixture", getEntries: () => [] },
      subscribe(fn) { emit = fn; return () => {}; },
      async sendCustomMessage(message) { reports.push(message); },
      clearQueue: () => ({ steering: [], followUp: [] }),
      async abort() {}, async prompt() {}, dispose() {},
    }, { toolWaits: waits });
    t.after(() => root.destroy());
    root.start();
    emit({ type: "agent_start" });
    emit({ type: "queue_update", steering: ["next"], followUp: [] });
    const job = Promise.withResolvers();
    const ops = waits.shell.wrap("bash", { exec: () => job.promise });
    await assert.rejects(ops.exec("sleep", ".", { onData() {} }), /still running/);
    emit({ type: "agent_end", messages: [] });
    job.resolve({ exitCode: 0 });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reports.length, 0);
    if (stop) await root.send({ type: "abort" });
    emit({ type: "agent_settled", aborted: stop });
    await until(() => !waits.active);
    assert.equal(reports.length, stop ? 0 : 1);
  });
}

test("transient beforeDelivery and pre-turn sendCustomMessage errors retry instead of deadlocking or dropping shell reports", async () => {
  const waits = new SessionToolWaits();
  const job = Promise.withResolvers();
  const reports = [];
  let beforeFails = 1;
  let sendFails = 1;
  waits.bind(
    {
      async sendCustomMessage(message) {
        if (sendFails > 0) {
          sendFails -= 1;
          throw new Error("Compaction in progress");
        }
        reports.push(message.content);
      },
    },
    () => true,
    () => {
      if (beforeFails > 0) {
        beforeFails -= 1;
        throw new Error("EBUSY: transient lock");
      }
    },
  );
  const bash = waits.shell.wrap("bash", { exec: () => job.promise });
  waits.setSteering(true);
  await assert.rejects(bash.exec("echo recovered", ".", { onData() {} }), /still running/);
  job.resolve({ exitCode: 0 });
  await until(() => reports.length === 1 && !waits.active);
  assert.equal(beforeFails, 0);
  assert.equal(sendFails, 0);
  assert.match(reports[0], /completed successfully/);
});

test("real SDK: an idle user prompt steers cleanly when a background shell wake already started a turn", { timeout: 20_000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-shell-wake-race-"));
  const release = () => writeFile(join(cwd, "release"), "");
  const toolWaits = new SessionToolWaits();
  const faux = fauxProvider({ models: [{ id: "wake-race" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settings = SettingsManager.inMemory();
  const services = await createAgentSessionServices({
    cwd, agentDir: cwd, modelRuntime, settingsManager: settings,
    resourceLoaderOptions: {
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [createProjectCommandBashExtension({ cwd, settings, background: toolWaits.shell })],
    },
  });
  const { session } = await createAgentSessionFromServices({
    services, sessionManager: SessionManager.create(cwd, join(cwd, "sessions")), model: faux.getModel("wake-race"),
  });
  const root = new AgentSessionWrapper(session, { toolWaits });
  root.start();
  t.after(async () => {
    await release();
    await root.shutdown();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  });

  const holdReportTurn = Promise.withResolvers();
  const contexts = [];
  const promptDoneEvents = [];
  root.onEvent((event) => {
    if (event.type === "prompt_done") promptDoneEvents.push(event);
  });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "echo s > started; until test -e release; do sleep 0.02; done; echo shell-done" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("yielded")]),
    async (ctx) => {
      contexts.push(ctx.messages);
      await holdReportTurn.promise;
      return fauxAssistantMessage([fauxText("handled shell completion")]);
    },
    (ctx) => {
      contexts.push(ctx.messages);
      return fauxAssistantMessage([fauxText("handled concurrent user prompt")]);
    },
  ]);

  await root.send({ type: "prompt", message: "start job" });
  await until(() => existsSync(join(cwd, "started")));
  await root.send({ type: "prompt", message: "steer first", streamingBehavior: "steer" });
  await until(() => !root.isRunning());
  const promptDoneBefore = promptDoneEvents.length;

  await release();
  await until(() => root.isRunning());
  // Client sends an idle prompt (no streamingBehavior) while the automatic shell report turn is already streaming.
  await root.send({ type: "prompt", message: "concurrent idle message" });
  assert.equal(promptDoneEvents.length, promptDoneBefore, "prompt_done must wait until the joined automatic turn settles");
  holdReportTurn.resolve();
  await until(() => promptDoneEvents.length === promptDoneBefore + 1 && !root.isRunning());
  assert.ok(contexts.some((msgs) => JSON.stringify(msgs).includes("concurrent idle message")));
  assert.equal(root.hasShellWork, false);
});
