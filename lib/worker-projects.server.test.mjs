import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createJiti } from "jiti";

const root = mkdtempSync(join(tmpdir(), "worker-projects-"));
process.env.PI_AGENT_HOME = root;
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
const serverId = randomUUID(), taskId = randomUUID(), ref = { serverId, taskId };
const task = { id: taskId, repo: "owner/repo", base: "main", branch: "work", model: "test/model", state: "running" };
const setup = { state: "failed", phase: "repo" };
const timestamp = new Date().toISOString();
const requests = [];
const { execFile, spawn } = childProcess;
childProcess.execFile = (...args) => { requests.push(["execFile", args[0]]); throw Error("unexpected Worker execution"); };
childProcess.spawn = (...args) => { requests.push(["spawn", args[0]]); throw Error("unexpected Worker execution"); };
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
const { workerSessionId } = await jiti.import("./worker-chat.ts");
const id = workerSessionId(ref);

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

test("cached Worker projects are not collected or executed by stable chat routes", async () => {
  const before = await cachedTasks(serverId);
  const { GET: list } = await jiti.import("../app/api/sessions/route.ts");
  const { GET: running } = await jiti.import("../app/api/agent/running/route.ts");
  const { GET: session } = await jiti.import("../app/api/sessions/[id]/route.ts");
  const { POST: send } = await jiti.import("../app/api/agent/[id]/route.ts");
  const { getRpcSessionInfos } = await jiti.import("./rpc-manager.ts");
  const req = () => new Request("http://localhost/", { headers: { host: "localhost" } });
  const listResponse = await list(req());
  assert.equal(listResponse.status, 200);
  const listing = await listResponse.json();
  assert.ok(!listing.sessions.some(row => row.id === id));
  assert.ok(!listing.runningSessionIds.includes(id));
  assert.ok(!(await (await running()).json()).runningSessionIds.includes(id));
  const params = { params: Promise.resolve({ id }) };
  for (const res of [await session(req(), params), await send(new Request("http://localhost/", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ type: "prompt", message: "do not run" }),
  }), params)]) {
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "worker_session");
  }
  assert.deepEqual(getRpcSessionInfos(), []);
  assert.deepEqual(requests, []);
  assert.deepEqual(await cachedTasks(serverId), before);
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
