import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { startCloudSubmission } = await jiti.import("./cloud-session-start.ts");
const { MAX_ATTACHED_IMAGE_BYTES, MAX_ATTACHED_IMAGES } = await jiti.import("./image-attachments.ts");
const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
function fixture(t) {
  const agentDir = mkdtempSync(join(tmpdir(), "remote-submit-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const target = { serverId: randomUUID(), repo: "owner/project", base: "feature/1", runtime: "debian" };
  const input = { ...target, requestId: randomUUID(), message: "sample private prompt", provider: "test", modelId: "fixture" };
  const log = [];
  const cwdForTask = task => join(agentDir, "cloud-workspaces", task);
  const deps = { agentDir, cwdForTask,
    async checkModel() { return true; },
    async checkController() { return undefined; },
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

test("validates images and model support before allocating a remote task", async t => {
  const { input, deps, log } = fixture(t);
  for (const images of [null, {}, [null], [{ ...image, type: "text" }], [{ ...image, mimeType: "text/plain" }],
    [{ ...image, data: "!!==" }], [{ ...image, data: "AAAA".repeat(Math.floor(MAX_ATTACHED_IMAGE_BYTES / 3) + 1) }],
    Array(MAX_ATTACHED_IMAGES + 1).fill(image)]) {
    assert.equal((await startCloudSubmission({ ...input, images }, deps)).status, 400);
  }
  assert.equal((await startCloudSubmission({ ...input, message: " ", images: [] }, deps)).status, 400);
  for (const message of ["/swarm", " /swarm board ", "/swarm !dir", `/swarm ${"x".repeat(8001)}`]) {
    assert.equal((await startCloudSubmission({ ...input, message }, deps)).status, 400);
  }
  assert.equal((await startCloudSubmission({ ...input, message: "!echo local", images: [image] }, deps)).status, 400);
  assert.equal((await startCloudSubmission({ ...input, message: "<referenced-session>", images: [image] }, deps)).status, 400);
  assert.equal((await startCloudSubmission({ ...input, message: '<attached_file name="private.txt">', images: [image] }, deps)).status, 400);
  assert.equal((await startCloudSubmission({ ...input, images: [image] }, { ...deps, async checkModel(_provider, _id, requiresImage) {
    assert.equal(requiresImage, true);
    return false;
  } })).status, 400);
  assert.deepEqual(log, []);
});

test("accepts image-only prompts, binds receipts to image bytes and MIME, and never stores the payload in the receipt", async t => {
  const { input, deps, log } = fixture(t);
  const prompt = { ...input, message: "", images: [{ ...image, previewUrl: "blob:client-only" }] };
  const checked = { ...deps, async open(binding, submission) {
    assert.equal(submission.message, "");
    assert.deepEqual(submission.images, [image]);
    return deps.open(binding);
  } };
  const result = await startCloudSubmission(prompt, checked);
  assert.equal(result.status, 200);
  assert.deepEqual(await startCloudSubmission({ ...prompt, images: [image] }, checked), result);
  for (const changed of [{ ...image, data: "AAAA" }, { ...image, mimeType: "image/jpeg" }]) {
    assert.equal((await startCloudSubmission({ ...prompt, images: [changed] }, checked)).status, 409);
  }
  const receipt = readFileSync(join(deps.agentDir, "pi-web", "cloud-submissions", `${input.requestId}.json`), "utf8");
  assert.ok(!receipt.includes(image.data) && !receipt.includes(image.mimeType) && !receipt.includes("blob:client-only"));
  assert.deepEqual(log, ["create", "open", "send"]);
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

test("missing controller is a retryable local preflight failure, not uncertain task creation", async t => {
  const { input, deps, log } = fixture(t);
  const result = await startCloudSubmission(input, { ...deps, async checkController() { return "not-configured"; } });
  assert.equal(result.status, 503);
  assert.equal(result.body.controllerIssue, "not-configured");
  assert.equal(result.body.checkWorker, undefined);
  assert.equal(existsSync(join(deps.agentDir, "pi-web", "cloud-submissions", `${input.requestId}.json`)), false);
  assert.deepEqual(log, []);
  assert.equal((await startCloudSubmission(input, deps)).status, 200);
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
