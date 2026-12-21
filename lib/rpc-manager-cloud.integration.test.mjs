import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";
import { Type } from "typebox";
import { linkDirectory } from "../scripts/test-platform.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true, tsconfigPaths: true });
const { AgentSession, ModelRuntime, SessionManager, defineTool } = await jiti.import("@earendil-works/pi-coding-agent");
const { cloudTaskCwd } = await jiti.import("./cloud-task.ts");
const { createCloudAgentSession, createCloudSessionServices } = await jiti.import("./cloud-session-policy.ts");
const { startRpcSession, setRpcSessionTools, getRpcSessionInfos } = await jiti.import("./rpc-manager.ts");

const task = "0123456789abcdef";
const selection = { provider: "cloud-fixture", modelId: "faux-cloud" };
const startNew = (cwd, options) => startRpcSession(`__fixture__${randomUUID()}`, "", cwd, options);

async function fixture(t, { paused = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-cloud-rpc-"));
  const agentDir = join(dir, "agent");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const wrappers = [];
  t.after(async () => {
    await Promise.all(wrappers.map((wrapper) => wrapper.shutdown()));
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const cwd = cloudTaskCwd(task);
  const bindings = join(agentDir, "pi-web", "cloud-tasks");
  const bindingPath = join(bindings, `${task}.json`);
  await Promise.all([mkdir(cwd, { recursive: true }), mkdir(bindings, { recursive: true })]);
  const setPaused = (value) => writeFile(bindingPath, JSON.stringify({
    task, runtime: "debian", repo: "fixture/example", base: "main", paused: value, pending: false,
    serverId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", sshHost: "honor-dev", snapshot: "a".repeat(40), github_sha: "b".repeat(40),
  }));
  await setPaused(paused);
  const faux = fauxProvider({ provider: selection.provider, models: [
    { id: selection.modelId, input: ["text", "image"] }, { id: "text-only", input: ["text"] },
  ] });
  const original = ModelRuntime.create;
  t.mock.method(ModelRuntime, "create", async (options) => {
    const runtime = await original.call(ModelRuntime, options);
    runtime.registerNativeProvider(faux.provider);
    await runtime.refresh({ allowNetwork: false });
    return runtime;
  });
  const keep = ({ session }) => (wrappers.push(session), session);
  return { agentDir, bindingPath, dir, cwd, setPaused, faux, keep };
}

async function history(f) {
  const id = randomUUID();
  const file = join(f.dir, `${id}.jsonl`);
  const timestamp = "2026-12-20T00:00:00.000Z";
  const data = [
    { type: "session", version: 3, id, cwd: f.cwd, timestamp },
    { type: "message", id: "12345678", parentId: null, timestamp, message: { role: "user", content: "historical cloud message" } },
  ].map(entry => JSON.stringify(entry) + "\n").join("");
  await writeFile(file, data);
  return { id, file, data };
}

async function assertNotStarted(f, saved, sdk) {
  assert.equal(await readFile(saved.file, "utf8"), saved.data);
  assert.equal(JSON.parse(await readFile(f.bindingPath, "utf8")).task, task);
  assert.equal(f.faux.state.callCount, 0);
  assert.equal(ModelRuntime.create.mock.callCount(), 0);
  assert.equal(sdk.mock.callCount(), 0);
  assert.deepEqual(getRpcSessionInfos(), []);
}

test("matching bindings cannot start fresh or persisted cloud sessions", async (t) => {
  const f = await fixture(t);
  const saved = await history(f);
  const sdk = t.mock.method(AgentSession.prototype, "prompt", AgentSession.prototype.prompt);
  const alias = join(f.dir, "alias");
  await linkDirectory(f.cwd, alias);
  for (const cwd of [f.cwd, alias]) {
    await assert.rejects(startNew(cwd, { cloudTask: task, initialModel: selection }), /require Pi Agent Beta/);
    await assert.rejects(startNew(cwd), /require Pi Agent Beta/);
  }
  await assert.rejects(startRpcSession(saved.id, saved.file, f.dir, { cloudTask: task }), /require Pi Agent Beta/);
  await assert.rejects(startRpcSession(saved.id, saved.file, f.dir), /require Pi Agent Beta/);
  await assert.rejects(setRpcSessionTools(saved.id, saved.file, ["bash"]), /require Pi Agent Beta/);
  await assertNotStarted(f, saved, sdk);
});

test("matching bindings cannot launch a cloud swarm or local extension", async (t) => {
  const f = await fixture(t);
  const saved = await history(f);
  const sdk = t.mock.method(AgentSession.prototype, "prompt", AgentSession.prototype.prompt);
  const marker = join(f.dir, "local-extension-ran");
  await mkdir(join(f.agentDir, "extensions"));
  await writeFile(join(f.agentDir, "extensions", "local.mjs"), `
    import { writeFileSync } from 'node:fs';
    export default () => writeFileSync(${JSON.stringify(marker)}, 'ran');
  `);
  await assert.rejects(startNew(f.cwd, { cloudTask: task, initialModel: selection, toolNames: ["bash"] }), /require Pi Agent Beta/);
  await assert.rejects(startRpcSession(saved.id, saved.file, f.cwd, { cloudTask: task }), /require Pi Agent Beta/);
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  await assertNotStarted(f, saved, sdk);
});

test("concurrent starts of a bound cloud session cannot launch coordinator or children", async (t) => {
  const f = await fixture(t);
  const saved = await history(f);
  const sdk = t.mock.method(AgentSession.prototype, "prompt", AgentSession.prototype.prompt);
  const results = await Promise.allSettled([
    startNew(f.cwd, { cloudTask: task, initialModel: selection }),
    startRpcSession(saved.id, saved.file, f.cwd, { cloudTask: task }),
  ]);
  for (const result of results) {
    assert.equal(result.status, "rejected");
    assert.match(result.reason.message, /require Pi Agent Beta/);
  }
  await assertNotStarted(f, saved, sdk);
});

test("paused and active matching bindings both reject session admission", async (t) => {
  const f = await fixture(t, { paused: true });
  const saved = await history(f);
  const sdk = t.mock.method(AgentSession.prototype, "prompt", AgentSession.prototype.prompt);
  for (const paused of [true, false]) {
    await f.setPaused(paused);
    await assert.rejects(startNew(f.cwd, { cloudTask: task, initialModel: selection }), /require Pi Agent Beta/);
    await assert.rejects(startRpcSession(saved.id, saved.file, f.dir), /require Pi Agent Beta/);
    await assertNotStarted(f, saved, sdk);
  }
});

test("SDK dispatches the renamed bridge handler, not a colliding built-in", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const services = await createCloudSessionServices(f.cwd, f.agentDir);
  const calls = [];
  const read = defineTool({ name: "read", label: "read", description: "Fixture bridge", parameters: Type.Object({ path: Type.String() }),
    async execute(_id, args) {
      calls.push(args.path);
      return { content: [{ type: "text", text: "bridge response" }], details: {} };
    },
  });
  const { session } = await createCloudAgentSession({ services, sessionManager: SessionManager.inMemory(f.cwd), model: f.faux.getModel() }, [read]);
  t.after(() => session.dispose());
  f.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("remote_read", { path: "src/example.txt" }), fauxToolCall("read", { path: "AGENTS.md" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("Read remotely");
  assert.deepEqual(calls, ["src/example.txt"]);
  const results = session.messages.filter((message) => message.role === "toolResult");
  assert.equal(results.find((result) => result.toolName === "remote_read").content[0].text, "bridge response");
  assert.equal(results.find((result) => result.toolName === "read").isError, true);
});
