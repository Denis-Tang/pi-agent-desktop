import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { startCloudSubmission } = await createJiti(import.meta.url).import("./cloud-session-start.ts");
function fixture(t) {
  const agentDir = mkdtempSync(join(tmpdir(), "remote-submit-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const target = { serverId: randomUUID(), repo: "owner/project", base: "feature/1", runtime: "debian" };
  const input = { ...target, requestId: randomUUID(), message: "sample private prompt", provider: "test", modelId: "fixture" };
  const log = [];
  const cwdForTask = task => join(agentDir, "cloud-workspaces", task);
  const deps = { agentDir, cwdForTask,
    async checkModel() { return true; },
    async sessionState() { return "available"; },
    async resume() { log.push("resume"); },
    async create(params) {
      assert.deepEqual(params, target);
      const task = randomUUID().replaceAll("-", "").slice(0, 16);
      log.push("create");
      return { task, cwd: cwdForTask(task) };
    },
    async open({ task, cwd }) {
      assert.equal(cwdForTask(task), cwd);
      log.push("open");
      return { sessionId: randomUUID(), async send() { log.push("send"); } };
    },
  };
  return { input, deps, log };
}

test("a duplicate request reopens the accepted session, even after a process restart", async t => {
  const { input, deps, log } = fixture(t);
  const result = await startCloudSubmission(input, deps);
  assert.equal(result.status, 200);
  assert.deepEqual(await startCloudSubmission(input, { ...deps }), result);
  assert.deepEqual(log, ["create", "open", "send"]);
  assert.equal((await startCloudSubmission({ ...input, base: "other" }, deps)).status, 409);
  const receipt = readFileSync(join(deps.agentDir, "pi-web", "cloud-submissions", `${input.requestId}.json`), "utf8");
  assert.ok(!receipt.includes(input.message));
  const other = await startCloudSubmission({ ...input, requestId: randomUUID() }, deps);
  assert.notEqual(other.body.task, result.body.task);
});

test("rejected model admission retries the same task, without echoing controller errors", async t => {
  const { input, deps, log } = fixture(t);
  const result = await startCloudSubmission(input, { ...deps, async open() {
    return { sessionId: randomUUID(), async send() { throw new Error("internal diagnostic"); } };
  } });
  assert.equal(result.status, 503);
  assert.doesNotMatch(result.body.error, /internal diagnostic/);
  const retry = await startCloudSubmission(input, deps);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.task, result.body.task);
  assert.deepEqual(log, ["create", "open", "send"]);
});

test("concurrent creation cannot duplicate checkout or retry an unconfirmed SSH write", async t => {
  const { input, deps, log } = fixture(t);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const pending = startCloudSubmission(input, { ...deps, async create() {
    started.resolve(); await gate.promise; throw new Error("uncertain");
  } });
  await started.promise;
  const concurrent = await startCloudSubmission(input, deps);
  gate.resolve();
  assert.equal((await pending).status, 503);
  assert.equal(concurrent.status, 409);
  assert.equal((await startCloudSubmission(input, deps)).status, 409);
  assert.deepEqual(log, []);
});

test("lost create acknowledgement and missing sessions require explicit recovery without another checkout", async t => {
  const { input, deps, log } = fixture(t);
  const task = "0123456789abcdef";
  const first = await startCloudSubmission(input, { ...deps, async create() { throw Object.assign(new Error("ambiguous"), { task }); } });
  assert.equal(first.body.task, task);
  assert.equal(first.body.recover, true);
  assert.equal((await startCloudSubmission(input, deps)).status, 409);
  assert.deepEqual(log, []);
  const retry = await startCloudSubmission({ ...input, recover: true }, deps);
  assert.equal(retry.body.task, task);
  assert.deepEqual(log, ["resume", "open", "send"]);
  const missing = await startCloudSubmission(input, { ...deps, async sessionState() { return "missing"; } });
  assert.equal(missing.body.recover, true);
  assert.equal(missing.status, 409);
  assert.equal((await startCloudSubmission({ ...input, message: "different" }, deps)).status, 409);
  assert.deepEqual(log, ["resume", "open", "send"]);
});

test("bad targets and empty messages never start a task", async t => {
  const { input, deps, log } = fixture(t);
  assert.equal((await startCloudSubmission(input, { ...deps, async checkModel() { return false; } })).status, 400);
  for (const change of [{ message: "!echo x" }, { requestId: "../escape" }, { repo: "-x" }, { serverId: "host" }, { base: "-x" }, { runtime: "docker" }, { modelId: "" }, { message: " " }]) {
    assert.equal((await startCloudSubmission({ ...input, ...change }, deps)).status, 400);
  }
  assert.deepEqual(log, []);
});
