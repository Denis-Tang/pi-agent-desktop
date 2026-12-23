import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createJiti } from "jiti";
import { MAX_SETUP_SCRIPT_BYTES } from "../../../../worker/project.mjs";

const root = mkdtempSync(join(tmpdir(), "worker-project-route-"));
process.env.PI_CODING_AGENT_DIR = root;
const serverId = randomUUID(), id = randomUUID(), repo = "owner/repo";
const calls = [];
let version = "0.4.0", result;
const { execFile } = childProcess;
childProcess.execFile = (command, args, options, cb) => ({
  stdin: { on() {}, end(input) {
    assert.equal(command, "ssh");
    const body = JSON.parse(input);
    calls.push({ body, command: args.at(-1), timeout: options.timeout });
    cb(null, JSON.stringify(body.action === "probe" ? { version } : result), "");
  } },
});
syncBuiltinESMExports();
after(() => {
  childProcess.execFile = execFile;
  syncBuiltinESMExports();
  rmSync(root, { recursive: true, force: true });
});
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { POST } = await jiti.import("./route.ts");
const { saveServers } = await jiti.import("@/lib/cloud-servers.ts");
await saveServers([{ id: serverId, name: "Fake", sshHost: "fake-project", enabled: true }], "0");
const post = (fields, headers = {}) => POST(new Request("http://localhost/api/cloud/worker", {
  method: "POST", headers: { host: "localhost", "x-pi-cloud": "status", "content-type": "application/json", ...headers },
  body: JSON.stringify({ serverId, extra: 1, ...fields }),
}));
const requests = [
  { action: "projects" }, { action: "projectSet", repo, setup: '"'.repeat(MAX_SETUP_SCRIPT_BYTES) },
  { action: "clearCache", repo }, { action: "deleteProject", repo, confirm: repo },
  { action: "finish", id, force: true }, { action: "setupLog", id },
];

test("relay and network clients cannot delete, clear or force finish", async () => {
  for (const request of requests.slice(2, 5)) {
    for (const headers of [{ "x-pi-relay-mark": "phone" }, { host: "192.168.1.2" }, { "x-forwarded-for": "10.0.0.1" }]) {
      assert.equal((await post(request, headers)).status, 403);
    }
  }
  assert.equal(calls.length, 0);
});

test("invalid project fields fail before even probing", async () => {
  calls.length = 0;
  for (const fields of [
    { action: "projectSet", repo, setup: "é".repeat(MAX_SETUP_SCRIPT_BYTES / 2 + 1) },
    { action: "clearCache", repo: "a/b.git" }, { action: "deleteProject", repo, confirm: repo.toUpperCase() },
    { action: "finish", id, force: false }, { action: "finish", id: "../bad" }, { action: "setupLog", id: [id] },
  ]) assert.equal((await post(fields)).status, 400);
  assert.equal(calls.length, 0);
});

test("older Workers only receive probes for project RPCs", async () => {
  calls.length = 0;
  for (version of ["0.2.0", "0.3.9"]) for (const request of requests) {
    const response = await post(request);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "worker_outdated");
  }
  assert.ok(calls.every(call => call.body.action === "probe"));
});

test("project RPCs forward extra fields with task locks and timeout only where specified", async () => {
  version = "0.4.0";
  result = { ok: true };
  for (const request of requests) {
    const response = await post(request);
    assert.equal(response.status, 200);
    const call = calls.at(-1);
    assert.deepEqual(call.body, { serverId, extra: 1, ...request });
    assert.equal(call.timeout, request.action === "projects" ? 40000 : 60000);
    if (request.id) assert.ok(call.command.includes("flock -o -w 5 " + id + ".lock"));
    else assert.doesNotMatch(call.command, /flock/);
  }
});

test("project failures never echo diagnostics even with a task id", async () => {
  version = "0.4.0";
  result = { error: "/private/output", id, detail: "private" };
  const response = await post({ action: "finish", id });
  assert.equal(response.status, 409);
  assert.doesNotMatch(await response.text(), /private/);
});

test("stop and status run without task flock so abort is never blocked by publish/merge CI waits", async () => {
  version = "0.6.0";
  result = { id, repo, base: "main", branch: "work", model: "a/b", state: "running", output: "" };
  for (const action of ["stop", "status"]) {
    const response = await post({ action, id });
    assert.equal(response.status, 200);
    assert.doesNotMatch(calls.at(-1).command, /flock/, `${action} must not block on task flock`);
  }
  const diffResp = await post({ action: "diff", id });
  assert.equal(diffResp.status, 200);
  assert.ok(calls.at(-1).command.includes("flock -o -w 5 " + id + ".lock"));
});
