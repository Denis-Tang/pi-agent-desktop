import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createJiti } from "jiti";
import { encodeFrame } from "../worker/chat.mjs";

const root = mkdtempSync(join(tmpdir(), "worker-projects-"));
process.env.PI_AGENT_HOME = root;
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
const serverId = randomUUID(), taskId = randomUUID(), ref = { serverId, taskId };
const task = { id: taskId, repo: "owner/repo", base: "main", branch: "work", model: "test/model", state: "completed" };
const setup = { state: "failed", phase: "repo" };
const timestamp = new Date().toISOString();
const history = Buffer.from([
  { type: "session", version: 3, id: taskId, cwd: "/repo", timestamp },
  { type: "message", id: "1", parentId: null, timestamp, message: { role: "user", content: "hello", timestamp: 1 } },
].map(line => JSON.stringify(line) + "\n").join(""));
let version, snapshot;
const requests = [];
const { execFile, spawn } = childProcess;
childProcess.execFile = (command, args, options, cb) => ({
  stdin: { on() {}, end(input) {
    assert.equal(command, "ssh");
    const { action } = JSON.parse(input);
    requests.push(action);
    cb(null, JSON.stringify(action === "probe" ? { version } : action === "list" ? { tasks: [snapshot] } : { error: "unexpected" }), "");
  } },
});
childProcess.spawn = command => {
  assert.equal(command, "ssh");
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
  });
  child.stdin.once("finish", () => {
    const { action, offset } = JSON.parse(child.stdin.read());
    requests.push(action);
    assert.equal(action, "history");
    child.stdout.write(encodeFrame({ ok: true, size: history.length, offset, length: history.length - offset }));
    child.stdout.end(history.subarray(offset));
    child.emit("close", 0);
  });
  return child;
};
syncBuiltinESMExports();
after(() => {
  Object.assign(childProcess, { execFile, spawn });
  syncBuiltinESMExports();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { saveServers } = await jiti.import("./cloud-servers.ts");
await saveServers([{ id: serverId, name: "Fake", sshHost: "fake-project", enabled: true }], "0");
const { cachedTasks, rememberTasks } = await jiti.import("./cloud-delivery-sync.ts");
const { listWorkerSessions, workerRow } = await jiti.import("./worker-session-registry.ts");
const { getWorkerSessionProxy, peekWorkerSessionProxy } = await jiti.import("./worker-session-proxy.ts");
const { workerSessionId } = await jiti.import("./worker-chat.ts");
const id = workerSessionId(ref);

async function refresh(v, row) {
  version = v;
  snapshot = row;
  globalThis.__piWorkerRegistry.servers.delete(serverId);
  await listWorkerSessions();
  const status = globalThis.__piWorkerRegistry.servers.get(serverId);
  for (let i = 0; i < 500 && status.busy; i++) await sleep(10);
  assert.equal(status.busy, false);
  return workerRow(ref);
}

test("deployment bundle includes the P3 modules", () => {
  const source = readFileSync(new URL("./worker-ssh.ts", import.meta.url), "utf8");
  const files = JSON.parse(source.match(/const files = (\[[^;]+\]);/)[1]);
  for (const name of ["project.mjs", "projects.mjs", "environment.mjs"]) assert.ok(files.includes(name), name);
});

test("old and new task summaries coexist without caching script output", async () => {
  assert.ok(await rememberTasks(serverId, [task]));
  assert.equal((await cachedTasks(serverId))[0].finished, undefined);
  for (const extra of [{ finished: 1 }, { setup: { state: "bad" } }, { setup: { state: "done", phase: "bad" } },
    { setup: { ...setup, log: "private" } }]) assert.equal(await rememberTasks(serverId, [{ ...task, ...extra }]), false);
  assert.ok(await rememberTasks(serverId, [{ ...task, finished: true, setup }]));
  assert.ok(await rememberTasks(serverId, [task]));
  const [row] = await cachedTasks(serverId);
  assert.equal(row.finished, true);
  assert.deepEqual(row.setup, setup);
});

test("chat and project capabilities are independent across Worker upgrades", async () => {
  for (const [v, outdated, capable] of [["0.2.9", true, false], ["0.3.0", false, false], ["0.4.0", false, true]]) {
    const row = await refresh(v, { ...task, runKey: randomUUID() });
    assert.equal(row.workerOutdated, outdated);
    assert.equal(row.projectsCapable, capable);
  }
});

test("finished sessions remain listed and readable without follow or prompt admission", async () => {
  const { POST } = await jiti.import("../app/api/agent/[id]/route.ts");
  const { readWorker, workerRows } = await jiti.import("./worker-session-dispatch.ts");
  await refresh("0.4.0", { ...task, runKey: randomUUID(), setup, finished: true });
  const req = new Request("http://localhost/api/agent/" + id, {
    method: "POST", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ type: "prompt", message: "test" }),
  });
  const [row] = await workerRows(req);
  assert.equal(row.worker.finished, true);
  assert.deepEqual(row.worker.setup, setup);
  const response = await POST(req, { params: Promise.resolve({ id }) });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "Worker prompt rejected", code: "prompt_rejected", accepted: false });
  assert.equal(peekWorkerSessionProxy(ref), undefined);
  const proxy = getWorkerSessionProxy(ref);
  const unsubscribe = proxy.onEvent(() => {});
  await assert.rejects(proxy.send({ type: "prompt", message: "test" }), { code: "prompt_rejected", accepted: false });
  const { sm } = await readWorker(req, id);
  assert.equal(sm.getEntries()[0].message.content, "hello");
  unsubscribe();
  assert.ok(requests.includes("history"));
  assert.ok(!requests.includes("send") && !requests.includes("follow"));
});

test("the client validates every project response and the task identity", async t => {
  const { requestWorker, WorkerResponseError } = await jiti.import("../components/worker-task-client.ts");
  const { SETUP_LOG_TAIL_BYTES } = await jiti.import("./worker-projects.ts");
  const project = { repo: task.repo, setup: null, repoInstall: false, sizes: { environment: null, checkouts: 1 },
    sessions: { total: 2, active: 1, finished: 1 }, updatedAt: timestamp };
  let result;
  t.mock.method(globalThis, "fetch", async () => Response.json(result));
  for (const [action, fields, good, bad] of [
    ["projects", {}, { projects: [project] }, { projects: [{ ...project, sizes: { environment: -1, checkouts: 0 } }] }],
    ["projectSet", { repo: task.repo, setup: null }, { ok: true }, { ok: false }],
    ["clearCache", { repo: task.repo }, { ok: true }, {}],
    ["deleteProject", { repo: task.repo, confirm: task.repo }, { ok: true }, { ok: "true" }],
    ["finish", { id: taskId }, { id: taskId, blocked: "dirty" }, { id: taskId, blocked: "unknown" }],
    ["finish", { id: taskId, force: true }, { id: taskId, finished: true }, { id: randomUUID(), finished: true }],
    ["setupLog", { id: taskId }, { log: "done" }, { log: "é".repeat(SETUP_LOG_TAIL_BYTES) }],
    ["status", { id: taskId }, { ...task, output: "", setup, finished: true }, { ...task, output: "", setup: "bad" }],
  ]) {
    const call = () => requestWorker(serverId, action, fields, new AbortController().signal);
    result = good;
    assert.deepEqual(await call(), good, action);
    result = bad;
    await assert.rejects(call(), WorkerResponseError, action);
  }
});

test("a finished cache update supersedes a stale running proxy", async () => {
  const runKey = randomUUID();
  await refresh("0.4.0", { ...task, state: "running", runKey });
  const proxy = getWorkerSessionProxy(ref);
  assert.ok(proxy.isRunning());
  assert.ok(await rememberTasks(serverId, [{ ...task, runKey, finished: true }]));
  const [row] = await listWorkerSessions();
  assert.equal(row.finished, true);
  assert.equal(proxy.isRunning(), false);
});
