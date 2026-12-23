import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { linkDirectory } from "../scripts/test-platform.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "pi-sync-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = root;
const { deliveryDir, transfersDir, AUTO_DOWNLOAD_BYTES } = await import("./cloud-delivery.ts");
const { syncDeliveries, downloadItem, readDeliveries, deliveryFilePath } = await import("./cloud-delivery-sync.ts");
const serverId = randomUUID();
const server = { id: serverId, name: "Test", enabled: true, sshHost: "fake" };
mkdirSync(join(root, "pi-web"));
const serverFile = join(root, "pi-web", "cloud-servers.json");
const writeServers = (...servers) => writeFileSync(serverFile, JSON.stringify({ revision: randomUUID(), servers }));
writeServers(server);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const item = (path, body = "data") => ({ path, type: "image", size: body.length, sha256: sha(body), origin: "auto", auto: true });
function fixture(items = [item("sub/a.png")], taskId = randomUUID()) {
  const id = randomUUID(), ids = [serverId, taskId];
  const manifest = { version: 1, id, taskId, runKey: randomUUID(), createdAt: new Date().toISOString(),
    source: { branch: "main", head: "1".repeat(40), dirty: false }, items, skipped: [] };
  const calls = [];
  const deps = {
    readServers: async () => ({ servers: [server] }),
    workerSSH: async (endpoint, req) => {
      assert.deepEqual(endpoint, server);
      assert.deepEqual(req, { action: "deliveries", id: taskId });
      return { deliveries: [manifest] };
    },
    workerReadStream: async (endpoint, req, sink) => {
      assert.deepEqual(endpoint, server);
      calls.push({ host: endpoint.sshHost, ...req });
      sink.end("data".slice(req.offset));
      await finished(sink);
    },
  };
  return { ids, id, manifest, calls, deps, dir: deliveryDir(...ids, id),
    sync: () => syncDeliveries(...ids, deps), list: () => readDeliveries(...ids),
    file: path => deliveryFilePath(...ids, id, path), part: join(transfersDir(...ids), sha("data") + ".part") };
}

test("verified files survive repeated sync, immutable manifest changes and dedupe by copy across deliveries", async () => {
  const a = fixture();
  await a.sync();
  const path = await a.file("sub/a.png");
  assert.equal(path, join(a.dir, "files", "sub", "a.png"));
  assert.equal(readFileSync(path, "utf8"), "data");
  assert.deepEqual(JSON.parse(readFileSync(join(a.dir, "manifest.json"))), a.manifest);
  assert.equal(a.calls.length, 1);
  assert.equal(existsSync(a.part), false);
  const b = fixture([item("copy.png")], a.ids[1]);
  await b.sync();
  assert.equal(b.calls.length, 0);
  assert.equal((await b.list()).deliveries.length, 2);
  writeFileSync(path, "mine");
  a.manifest.items = [item("sub/a.png", "different")];
  await a.sync();
  assert.equal(readFileSync(path, "utf8"), "mine");
  assert.equal(readFileSync(await b.file("copy.png"), "utf8"), "data");
  assert.equal(a.calls.length, 1);
});

test("resume hashes the entire part, drops corruption and continues other items", async () => {
  const a = fixture([item("bad.png", "nope"), item("sub/a.png")]);
  mkdirSync(transfersDir(...a.ids), { recursive: true });
  writeFileSync(a.part, "da");
  await a.sync();
  const [view] = (await a.list()).deliveries;
  assert.equal(view.items["bad.png"].state, "failed");
  assert.equal(existsSync(join(transfersDir(...a.ids), sha("nope") + ".part")), false);
  assert.equal(await a.file("bad.png"), undefined);
  assert.equal(view.items["sub/a.png"].state, "saved");
  assert.deepEqual(a.calls[1], { host: "fake", action: "deliveryRead", id: a.ids[1], deliveryId: a.id, path: "sub/a.png", offset: 2 });
  assert.equal(readFileSync(await a.file("sub/a.png"), "utf8"), "data");
  const b = fixture();
  mkdirSync(transfersDir(...b.ids), { recursive: true });
  writeFileSync(b.part, "XX");
  await b.sync();
  assert.equal(existsSync(b.part), false);
  assert.equal(await b.file("sub/a.png"), undefined);
});

test("manual files wait for a request, short successful transfers fail verification", async () => {
  const a = fixture([{ ...item("large.png"), auto: false, size: AUTO_DOWNLOAD_BYTES + 1 }]);
  await a.sync();
  assert.equal((await a.list()).deliveries[0].items["large.png"].state, "manual");
  assert.equal(a.calls.length, 0);
  await downloadItem(...a.ids, a.id, "large.png", a.deps);
  assert.equal(a.calls.length, 1);
  assert.equal((await a.list()).deliveries[0].items["large.png"].state, "failed");
  assert.equal(existsSync(a.part), false);
  await a.sync();
  assert.equal(a.calls.length, 1);
});

test("manual download resumes a large part only after the explicit request", async () => {
  const hash = createHash("sha256"), block = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < AUTO_DOWNLOAD_BYTES; i += block.length) hash.update(block);
  const sha256 = hash.update("x").digest("hex");
  const size = AUTO_DOWNLOAD_BYTES + 1;
  const a = fixture([{ ...item("large.png"), auto: false, size, sha256 }]);
  await a.sync();
  const part = join(transfersDir(...a.ids), sha256 + ".part");
  mkdirSync(transfersDir(...a.ids), { recursive: true });
  writeFileSync(part, "");
  truncateSync(part, size - 1);
  let offset;
  a.deps.workerReadStream = async (_, req, sink) => { offset = req.offset; sink.end("x"); };
  await downloadItem(...a.ids, a.id, "large.png", a.deps);
  assert.equal(offset, size - 1);
  assert.equal(statSync(await a.file("large.png")).size, size);
  assert.equal(existsSync(part), false);
});

test("interrupted transfers keep the part and redact errors, then resume on next sync", async () => {
  const a = fixture();
  const read = a.deps.workerReadStream;
  a.deps.workerReadStream = async (_, req, sink) => {
    await new Promise(resolve => sink.write("da", resolve));
    throw Error("private detail");
  };
  await a.sync();
  const view = await a.list();
  assert.equal(view.deliveries[0].items["sub/a.png"].state, "failed");
  assert.ok(!JSON.stringify(view).includes("private detail"));
  assert.equal(readFileSync(a.part, "utf8"), "da");
  a.deps.workerReadStream = read;
  await a.sync();
  assert.equal(a.calls[0].offset, 2);
  assert.equal(readFileSync(await a.file("sub/a.png"), "utf8"), "data");
});

test("single flight, atomic progress readable mid-transfer, one download per server across tasks", async () => {
  const a = fixture(), b = fixture();
  let lists = 0, active = 0, peak = 0;
  const list = a.deps.workerSSH;
  a.deps.workerSSH = (...args) => { lists++; return list(...args); };
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  a.deps.workerReadStream = b.deps.workerReadStream = async (_, req, sink) => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => sink.write("da", resolve));
    started.resolve();
    await resume.promise;
    sink.end("ta");
    await finished(sink);
    active--;
  };
  const running = Promise.all([a.sync(), a.sync()]);
  await Promise.race([started.promise, running.then(() => assert.fail("no download"))]);
  const other = b.sync();
  try {
    const view = await a.list();
    assert.equal(view.syncing, true);
    assert.deepEqual(view.deliveries[0].items["sub/a.png"], { state: "downloading", received: 2 });
    assert.ok(JSON.parse(readFileSync(join(a.dir, "state.json"))));
    assert.equal(await a.file("sub/a.png"), undefined);
  } finally {
    resume.resolve();
    await Promise.all([running, other]);
  }
  assert.equal(peak, 1);
  assert.equal(lists, 1);
  assert.equal((await a.list()).syncing, false);
  assert.ok(!readdirSync(a.dir).some(name => name.endsWith(".tmp")));
});

test("offline and outdated preserve local results and last successful sync without retrying", async () => {
  const a = fixture();
  await a.sync();
  const { lastSyncedAt } = await a.list();
  assert.ok(lastSyncedAt);
  a.deps.workerSSH = async () => { throw Error("private detail"); };
  await a.sync();
  const stale = await a.list();
  assert.equal(stale.offline, true);
  assert.equal(stale.lastSyncedAt, lastSyncedAt);
  assert.equal(stale.deliveries[0].items["sub/a.png"].state, "saved");
  let calls = 0;
  a.deps.workerSSH = async () => { calls++; return { error: "Invalid worker operation" }; };
  await a.sync();
  const old = await a.list();
  assert.ok(old.workerOutdated);
  assert.equal(old.offline, false);
  assert.equal(calls, 1);
  assert.equal(readFileSync(await a.file("sub/a.png"), "utf8"), "data");
});

test("a directory switched to a junction during a transfer cannot receive the verified file", async () => {
  const a = fixture();
  const outside = join(root, "redirected"), sub = join(a.dir, "files", "sub");
  mkdirSync(outside);
  const read = a.deps.workerReadStream;
  a.deps.workerReadStream = async (...args) => {
    await read(...args);
    rmSync(sub, { recursive: true });
    symlinkSync(outside, sub, "junction");
  };
  await a.sync();
  assert.deepEqual(readdirSync(outside), []);
  assert.equal((await a.list()).deliveries[0].items["sub/a.png"].state, "failed");
});

test("foreign task, traversal and directory junctions cannot redirect reads or writes", async () => {
  for (const patch of [{ items: [item("../../escape.png")] }, { taskId: randomUUID() }]) {
    const a = fixture();
    Object.assign(a.manifest, patch);
    await a.sync();
    assert.equal(a.calls.length, 0);
    assert.deepEqual((await a.list()).deliveries, []);
  }
  const a = fixture();
  const outside = join(root, "outside");
  mkdirSync(outside);
  mkdirSync(join(a.dir, "files"), { recursive: true });
  symlinkSync(outside, join(a.dir, "files", "sub"), "junction");
  await a.sync();
  assert.deepEqual(readdirSync(outside), []);
  const b = fixture();
  await b.sync();
  rmSync(join(b.dir, "files", "sub"), { recursive: true });
  symlinkSync(outside, join(b.dir, "files", "sub"), "junction");
  writeFileSync(join(outside, "a.png"), "data");
  assert.equal(await b.file("sub/a.png"), undefined);
});

test("replacing the delivery itself cannot redirect state writes", async () => {
  const a = fixture(), outside = join(root, randomUUID());
  mkdirSync(outside);
  const read = a.deps.workerReadStream;
  a.deps.workerReadStream = async (...args) => {
    await read(...args);
    rmSync(a.dir, { recursive: true });
    await linkDirectory(outside, a.dir);
  };
  await a.sync().catch(error => assert.match(error.message, /Invalid delivery directory/));
  assert.deepEqual(readdirSync(outside), []);
});

test("desktop follows opaque cursors up to 50 manifests including skip-only results", async () => {
  const a = fixture([]);
  const calls = [];
  a.deps.workerSSH = async (_, { cursor }) => {
    calls.push(cursor);
    return { deliveries: Array.from({ length: 25 }, () => ({ ...a.manifest, id: randomUUID(),
      skipped: [{ path: "big.mov", reason: "too-large" }], skippedMore: 3 })), next: "cursor-" + calls.length };
  };
  await a.sync();
  assert.deepEqual(calls, [undefined, "cursor-1"]);
  const { deliveries } = await a.list();
  assert.equal(deliveries.length, 50);
  assert.ok(deliveries.every(view => view.manifest.skippedMore === 3));
});

test("a request after listing coalesces into one fresh pass after this transfer", async () => {
  const a = fixture(), b = fixture([item("second.png")], a.ids[1]);
  let lists = 0;
  const read = a.deps.workerReadStream;
  a.deps.workerSSH = async () => ({ deliveries: [++lists === 1 ? a.manifest : b.manifest] });
  a.deps.workerReadStream = async (...args) => {
    a.sync();
    a.sync();
    await read(...args);
    assert.equal(lists, 1);
  };
  await a.sync();
  assert.equal(lists, 2);
  assert.ok(await b.file("second.png"));
});

test("offline reads recover a verified rename before the saved write and remember the result", async t => {
  const a = fixture([item("a.png"), item("bad.png")]);
  await a.sync();
  const state = join(a.dir, "state.json");
  const previous = JSON.parse(readFileSync(state));
  previous.items = { "a.png": { state: "downloading", received: 4 }, "bad.png": { state: "failed" } };
  writeFileSync(state, JSON.stringify(previous));
  const bad = join(a.dir, "files", "bad.png");
  writeFileSync(bad, "mine");
  const reads = t.mock.method(fs, "createReadStream");
  syncBuiltinESMExports();
  t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
  const [view] = (await a.list()).deliveries;
  assert.equal(view.items["a.png"].state, "saved");
  assert.equal(view.items["bad.png"].state, "failed");
  assert.ok(await a.file("a.png"));
  assert.equal(JSON.parse(readFileSync(state)).items["a.png"].state, "saved");
  await a.list();
  assert.equal(reads.mock.callCount(), 2, "hash each existing final file once");
  rmSync(bad);
  writeFileSync(bad, "data");
  assert.ok(await a.file("bad.png"));
});

test("a modified saved source falls back to SSH without touching the user's file", async () => {
  const a = fixture(), b = fixture([item("copy.png")], a.ids[1]);
  await a.sync();
  const original = await a.file("sub/a.png");
  writeFileSync(original, "mine");
  await b.sync();
  assert.equal(readFileSync(original, "utf8"), "mine");
  assert.equal(b.calls.length, 1);
  assert.equal(b.calls[0].offset, 0);
  assert.equal(readFileSync(await b.file("copy.png"), "utf8"), "data");
});

test("a delivery manifest may not stream from the device that takes over the alias", async t => {
  const { workerReadStream } = await import("./worker-ssh.ts");
  const a = fixture();
  t.after(() => writeServers(server));
  const list = a.deps.workerSSH;
  a.deps.workerSSH = async (...args) => {
    const manifest = await list(...args);
    writeServers({ ...server, sshHost: "renamed" }, { ...server, id: randomUUID(), name: "Replacement" });
    return manifest;
  };
  let selected, spawned = 0;
  a.deps.workerReadStream = (endpoint, req, sink, opts) => {
    selected = endpoint;
    return workerReadStream(endpoint, req, sink, { ...opts, spawn: () => { spawned++; throw Error("Unexpected spawn"); } });
  };
  await a.sync();
  assert.deepEqual(selected, server);
  assert.equal(spawned, 0);
  assert.equal(await a.file("sub/a.png"), undefined);
  assert.equal((await a.list()).deliveries[0].items["sub/a.png"].state, "failed");
});

for (const mismatch of [{ size: 5 }, { sha256: sha("mine") }]) test("reject header before body and drop part: " + Object.keys(mismatch)[0], async () => {
  const { workerReadStream } = await import("./worker-ssh.ts");
  const a = fixture();
  mkdirSync(transfersDir(...a.ids), { recursive: true });
  writeFileSync(a.part, "da");
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill() { this.killed = true; this.stdout.destroy(); },
  });
  let written;
  a.deps.workerReadStream = async (host, req, sink, opts) => {
    const spawn = () => {
      setImmediate(() => {
        child.stdout.end(JSON.stringify({ ok: true, size: 4, sha256: sha("data"), ...mismatch }) + "\nta");
        child.emit("close", 0);
      });
      return child;
    };
    try { await workerReadStream(host, req, sink, { ...opts, spawn }); }
    finally { written = sink.bytesWritten; }
  };
  await a.sync();
  assert.equal(written, 0);
  assert.ok(child.killed);
  assert.equal(existsSync(a.part), false);
  assert.equal((await a.list()).deliveries[0].items["sub/a.png"].state, "failed");
});

test("WorkerFrameMismatch without an existing .part file still marks failed and downloads subsequent items", async () => {
  const { WorkerFrameMismatch } = await import("./worker-ssh.ts");
  const a = fixture([item("first.png", "bad"), item("second.png")]);
  const read = a.deps.workerReadStream;
  a.deps.workerReadStream = async (host, req, sink, opts) => {
    if (req.path === "first.png") {
      sink.destroy();
      rmSync(join(transfersDir(...a.ids), sha("bad") + ".part"), { force: true });
      throw new WorkerFrameMismatch("manifest mismatch");
    }
    return read(host, req, sink, opts);
  };
  await a.sync();
  const [view] = (await a.list()).deliveries;
  assert.equal(view.items["first.png"].state, "failed");
  assert.equal(view.items["second.png"].state, "saved");
  assert.equal(readFileSync(await a.file("second.png"), "utf8"), "data");
});
