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
const { createCloudTools } = await jiti.import("./cloud-tools.ts");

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
  await release();
  await until(() => ends.length === 2 && !root.isRunning());
  assert.match(JSON.stringify(contexts[1].at(-1)), /actual-completion/);
  assert.equal(session.sessionManager.getEntries().filter(e => e.customType === "pi-web:shell-completion").length, 1);
  assert.equal(root.hasShellWork, false);
  assert.deepEqual(pushed, [root.sessionId]);
});

test("Debian bridge: a steer queued before tool start yields without cancelling or dispatching twice", async () => {
  const waits = new SessionToolWaits();
  const job = Promise.withResolvers();
  const reports = [];
  let calls = 0;
  let busy = true;
  waits.bind({ async sendCustomMessage(m) { reports.push(m.content); } }, () => !busy);
  const bash = createCloudTools("task", async () => { calls++; return job.promise; }, waits.shell)[0];
  waits.setSteering(true);
  const result = await bash.execute("id", { command: "sleep 10" });
  assert.match(result.content[0].text, /background/i);
  job.resolve({ stdout: "remote-result", stderr: "", exitCode: 0 });
  await until(() => !waits.shell.active);
  assert.equal(waits.active, true);
  assert.deepEqual(reports, []);
  busy = false;
  waits.scheduleDelivery();
  await until(() => reports.length === 1);
  assert.match(reports[0], /remote-result/);
  assert.equal(calls, 1);
});
