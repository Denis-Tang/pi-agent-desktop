import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createJiti } from "jiti";
import { encodeFrame, validFollowRequest, validHistoryRequest } from "../worker/chat.mjs";

const root = mkdtempSync(join(tmpdir(), "pi-worker-core-"));
process.env.PI_CODING_AGENT_DIR = root;
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { readServers, saveServers } = await jiti.import("./cloud-servers.ts");
const serverId = randomUUID();
const server = { id: serverId, name: "Fake", sshHost: "fake-chat", enabled: true };
await saveServers([server], "0");
const replaceServer = async (...rows) => saveServers(rows, (await readServers()).revision);

const tasks = new Map(), requests = [], children = [];
let version = "0.3.0", offline = false, listGate, probeGate;
const scriptedProbes = [];
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const count = action => requests.filter(r => r.action === action).length;
const text = value => ({ role: "assistant", content: [{ type: "text", text: value }] });
const delta = value => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: value } });
async function until(check) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail("Timed out: " + check);
}

// Both subprocess APIs read the exact JSON sent over stdin. No real executable.
const { spawn, execFile } = childProcess;
childProcess.execFile = (command, args, options, cb) => ({
  stdin: { on() {}, async end(input) {
    assert.equal(command, "ssh");
    const req = JSON.parse(input);
    requests.push(req);
    const snapshot = req.action === "list" ? [...tasks.values()].map(t => ({ ...t.row, output: "not cached" })) : null;
    if (snapshot) await listGate;
    if (req.action === "probe" && probeGate) await probeGate;
    if (offline) return cb({ code: 1 }, "", "private");
    const reply = req.action === "probe" ? (scriptedProbes.length ? scriptedProbes.shift() : { version })
      : snapshot ? { tasks: snapshot }
      : await tasks.get(req.id).rpc(req);
    if (reply === null) return cb({ code: 1 }, "", "private");
    cb(null, JSON.stringify(reply), "");
  } },
});
childProcess.spawn = (command, args) => {
  assert.equal(command, "ssh");
  assert.doesNotMatch(args.at(-1), /flock/);
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    frame(frame) { this.stdout.write(encodeFrame(frame)); },
    end(code = 0) { this.stdout.end(); this.emit("close", code); },
    kill() { this.killed = true; this.stdout.destroy(); },
  });
  children.push(child);
  child.stdin.once("finish", async () => {
    const req = JSON.parse(child.stdin.read());
    requests.push(req);
    const t = tasks.get(req.id);
    if (req.action === "follow") {
      assert.ok(validFollowRequest(req));
      t.connections.push({ req, child });
      await t.headerGate;
      child.frame({ ok: true, protocol: 1, runKey: t.row.runKey, state: t.row.state,
        seq: t.seq, bytes: t.file.length, streaming: t.streaming });
      if (req.runKey === t.row.runKey) for (const frame of t.log) if (frame.seq > req.afterSeq) child.frame(frame);
      return;
    }
    assert.ok(validHistoryRequest(req));
    t.offsets.push(req.offset);
    await t.beforeRead?.(req);
    const { offset } = req, size = t.file.length;
    if (offset > size || (offset && sha(t.file.subarray(Math.max(0, offset - 4096), offset)) !== req.tailSha256)) {
      child.frame({ ok: true, reset: true, size });
    } else {
      const length = Math.min(t.chunk, size - offset);
      child.frame({ ok: true, size, offset, length });
      if (offset !== t.cut) child.stdout.write(t.file.subarray(offset, offset + length));
    }
    child.end();
  });
  return child;
};
syncBuiltinESMExports();
after(async () => {
  await globalThis.__piWorkerRegistry?.poll;
  for (const child of children) child.kill();
  Object.assign(childProcess, { spawn, execFile });
  syncBuiltinESMExports();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const { workerSessionId, PROXY_IDLE_CLOSE_MS } = await jiti.import("./worker-chat.ts");
const { workerSessionMirrorPath, workerMirrorStatePath } = await jiti.import("./worker-chat-paths.ts");
const { rememberTasks, cachedTasks } = await jiti.import("./cloud-delivery-sync.ts");
const { syncWorkerSessionMirror } = await jiti.import("./worker-session-mirror.ts");
const registry = await jiti.import("./worker-session-registry.ts");
const { getWorkerSessionProxy, peekWorkerSessionProxy } = await jiti.import("./worker-session-proxy.ts");
const { createAgentEventStream } = await jiti.import("./agent-event-stream.ts");

async function fixture(state = "running", legacy = false) {
  const taskId = randomUUID(), ref = { serverId, taskId }, id = workerSessionId(ref);
  const row = { id: taskId, repo: "test/repo", branch: "dev", base: "main", model: "test/org/model", state };
  if (!legacy) Object.assign(row, { runKey: randomUUID(), title: "hello", updatedAt: "2025-01-01T00:00:00.000Z", sessionBytes: 0 });
  const t = {
    row, id, ref, path: workerSessionMirrorPath(serverId, taskId), file: Buffer.alloc(0),
    chunk: Infinity, offsets: [], connections: [], log: [], seq: 0, streaming: null,
    get child() { return this.connections.at(-1).child; },
    append(value) { this.file = Buffer.concat([this.file, Buffer.from(value)]); },
    event(event, live = true) {
      const frame = { seq: ++this.seq, bytes: this.file.length, event };
      this.log.push(frame);
      if (live) this.child.frame(frame);
    },
    finish(state = "completed") {
      this.row.state = state;
      this.child.frame({ end: true, state, bytes: this.file.length, ...(state === "failed" ? { error: "private" } : {}) });
      this.child.end();
    },
    sync(options) { return syncWorkerSessionMirror(ref, options); },
    read() { return readFileSync(this.path, "utf8"); },
    rpc() { return this.row; },
  };
  tasks.set(taskId, t);
  assert.equal(await rememberTasks(serverId, [row]), true);
  assert.deepEqual(await registry.workerSessionRef(id), ref);
  return t;
}

test("registry cache, saved ids, single flight, probe TTL, offline and unwatched completion", async t => {
  const old = await fixture("completed", true), live = await fixture();
  const cached = await cachedTasks(serverId);
  assert.equal(cached.find(r => r.id === old.ref.taskId).serverUpdatedAt, undefined);
  const saved = cached.find(r => r.id === live.ref.taskId);
  assert.equal(saved.serverUpdatedAt, live.row.updatedAt);
  assert.notEqual(saved.updatedAt, live.row.updatedAt);
  assert.equal(saved.title, "hello");
  assert.equal(saved.runKey, live.row.runKey);
  assert.equal(saved.sessionBytes, 0);
  assert.equal(await registry.workerSessionRef(live.ref.taskId), undefined);
  assert.equal(await registry.workerSessionRef(workerSessionId({ ...live.ref, taskId: randomUUID() })), undefined);
  assert.equal(await registry.workerSessionRef(workerSessionId({ ...live.ref, serverId: randomUUID() })), undefined);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const gate = Promise.withResolvers();
  listGate = gate.promise;
  version = "0.2.0";
  const rows = await registry.listWorkerSessions();
  assert.equal(rows.length, 2);
  assert.ok(statSync(rows[0].cwd).isDirectory());
  assert.deepEqual(registry.runningWorkerSessionIds(), [live.id]);
  await until(() => count("list") === 1);
  now += 5500;
  await registry.listWorkerSessions();
  assert.equal(count("list"), 1);
  gate.resolve();
  await until(() => registry.workerRow(live.ref).workerOutdated);
  offline = true;
  await registry.listWorkerSessions();
  await until(() => registry.workerRow(live.ref).offline);
  assert.deepEqual(registry.runningWorkerSessionIds(), [live.id]);
  await registry.listWorkerSessions();
  assert.equal(count("list"), 2);
  assert.equal(count("probe"), 1);
  assert.equal(requests.find(r => r.action === "probe").versionOnly, true, "refreshing the sidebar does not need a GitHub sign-in check");
  offline = false;
  version = "0.3.0";
  live.row.state = "completed";
  live.append('{"ok":1}\n');
  live.row.sessionBytes = live.file.length;
  let changes = 0;
  const unsubscribe = registry.onWorkerSessionsChanged(() => {
    assert.equal(live.read(), live.file.toString());
    changes++;
  });
  now += 610000;
  await registry.listWorkerSessions();
  await until(() => changes === 1);
  unsubscribe();
  assert.deepEqual(registry.runningWorkerSessionIds(), []);
  assert.equal(count("probe"), 2);
  assert.equal(registry.workerRow(live.ref).workerOutdated, false);
  assert.equal(registry.workerRow(live.ref).streamingCapable, false);
  await globalThis.__piWorkerRegistry.poll;
});

test("mirror commits complete lines, resumes after disconnect, hashes tails and skips unchanged sizes", async () => {
  const t = await fixture();
  assert.deepEqual(await t.sync(), { path: null, size: 0, offline: false });
  assert.equal(t.offsets.length, 0);
  t.chunk = 4;
  t.append("123\n456\n789");
  t.cut = 4;
  assert.equal((await t.sync({ minBytes: 8 })).offline, true);
  assert.equal(t.read(), "123\n");
  t.cut = undefined;
  assert.equal((await t.sync()).size, 8);
  assert.deepEqual(t.offsets, [0, 4, 4, 8]);
  assert.equal(t.read(), "123\n456\n");
  t.chunk = 4100;
  t.append("中".repeat(2000) + "\n");
  assert.equal((await t.sync()).size, t.file.length);
  assert.equal(t.offsets[4], 11, "the next sync continues the partial line from staging");
  assert.equal(t.read(), t.file.toString());
  assert.deepEqual(JSON.parse(readFileSync(workerMirrorStatePath(serverId, t.ref.taskId))), { size: t.file.length, sha256: sha(t.file) });
  const n = t.offsets.length;
  await rememberTasks(serverId, [{ ...t.row, sessionBytes: t.file.length }]);
  await t.sync();
  assert.equal(t.offsets.length, n);
});

test("reset swaps only after a complete download, timeout leaves serialized sync running", async () => {
  const t = await fixture();
  t.append("123\n");
  await t.sync({ minBytes: 4 });
  t.file = Buffer.from("456\n789\n");
  t.chunk = 4;
  t.cut = 4;
  // First mismatch resets, then the replacement breaks on its second block.
  assert.equal((await t.sync()).offline, true);
  assert.equal(t.read(), "123\n");
  t.cut = undefined;
  const gate = Promise.withResolvers();
  t.beforeRead = () => gate.promise;
  const slow = t.sync({ waitMs: 20 });
  const second = t.sync({ minBytes: 8 });
  assert.deepEqual(await slow, { path: t.path, size: 4, offline: true });
  await until(() => t.offsets.length >= 5);
  assert.equal(t.offsets.length, 5);
  assert.equal(t.read(), "123\n");
  gate.resolve();
  assert.equal((await second).size, 8);
  assert.equal(t.read(), t.file.toString());
});

test("one follow per proxy, partial tool arguments, idle grace, and snapshot repair after a gap", async t => {
  const f = await fixture();
  f.streaming = { role: "assistant", content: [{ type: "toolCall", id: "c", name: "read", arguments: {}, partialJson: '{"x":' }] };
  assert.equal(peekWorkerSessionProxy(f.ref), undefined);
  const proxy = getWorkerSessionProxy(f.ref);
  assert.equal(peekWorkerSessionProxy(f.ref), proxy);
  const events = [];
  const off = proxy.onEvent(e => events.push(e));
  const second = proxy.onEvent(() => {});
  await proxy.ready(2000);
  assert.equal(proxy.streamingMessage.content[0].rawInput, '{"x":');
  f.event({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "1}" } });
  await until(() => proxy.streamingMessage.content[0].rawInput === '{"x":1}');
  assert.equal(f.connections.length, 1);
  f.streaming = text("recovered");
  f.append("1\n");
  f.child.frame({ gap: true, seq: ++f.seq, bytes: 2 });
  await until(() => f.connections.length === 2 && proxy.visibleBytes() === 2);
  assert.equal(f.connections[1].req.runKey, undefined);
  assert.equal(f.read(), "1\n");
  assert.deepEqual(events.slice(-2).map(e => e.type), ["agent_end", "message_start"]);
  assert.deepEqual(proxy.streamingMessage, f.streaming);
  f.append("2\n");
  f.event({ type: "tool_execution_start", toolCallId: "c", toolName: "read" });
  await until(() => proxy.visibleBytes() === 4);
  const previous = events.length;
  assert.equal(proxy.eventsSince(randomUUID(), 0), null);
  await until(() => events.length > previous);
  assert.equal(f.read(), "1\n2\n");
  assert.deepEqual(events.slice(-2).map(e => e.type), ["agent_end", "message_start"]);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  off();
  t.mock.timers.tick(PROXY_IDLE_CLOSE_MS);
  assert.ok(!f.child.killed);
  second();
  t.mock.timers.tick(PROXY_IDLE_CLOSE_MS - 1);
  assert.ok(!f.child.killed);
  t.mock.timers.tick(1);
  t.mock.timers.reset();
  await until(() => f.child.killed);
});

test("ready times out without declaring completion and later admits the header", async () => {
  const f = await fixture(), gate = Promise.withResolvers();
  f.headerGate = gate.promise;
  f.streaming = text("late");
  const proxy = getWorkerSessionProxy(f.ref);
  const off = proxy.onEvent(() => {});
  await proxy.ready(20);
  assert.ok(proxy.isRunning());
  assert.equal(proxy.streamingMessage, null);
  gate.resolve();
  await proxy.ready(2000);
  assert.deepEqual(proxy.streamingMessage, f.streaming);
  f.finish();
  await until(() => !proxy.isRunning());
  off();
});

test("unconfirmed transport failure retries only the same submission", async () => {
  const f = await fixture("completed");
  const proxy = getWorkerSessionProxy(f.ref);
  const ids = [];
  f.rpc = req => { ids.push(req.requestId); return null; };
  await assert.rejects(proxy.send({ type: "prompt", message: "next" }), error =>
    error.message === "Worker submission unconfirmed" && error.accepted === undefined);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.equal(proxy.runState().isPromptRunning, false);
});

test("ambiguous send never retries on the server that takes over the alias", async () => {
  const f = await fixture("completed");
  const proxy = getWorkerSessionProxy(f.ref);
  const before = count("send");
  try {
    f.rpc = async () => {
      await replaceServer({ ...server, sshHost: "original-now-renamed" }, { ...server, id: randomUUID(), name: "Replacement" });
      return null; // The first send may have executed, but its response was lost.
    };
    await assert.rejects(proxy.send({ type: "prompt", message: "next" }), /Worker submission unconfirmed/);
    assert.equal(count("send") - before, 1);
    assert.equal(proxy.runState().isPromptRunning, false);
  } finally { await replaceServer(server); }
});

test("follow reconnect and its history watermark stay bound to the original endpoint", async () => {
  const f = await fixture();
  const proxy = getWorkerSessionProxy(f.ref);
  const off = proxy.onEvent(() => {});
  try {
    await proxy.ready(2000);
    assert.equal(f.connections.length, 1);
    const original = f.child;
    await replaceServer({ ...server, sshHost: "new-config" });
    f.append('{"type":"message"}\n');
    f.event({ type: "agent_end" }); // Needs a separate history RPC before it can publish the watermark.
    await until(() => original.killed);
    await sleep(420); // The first automatic reconnect would have run by then.
    assert.equal(f.connections.length, 1);
    assert.deepEqual(f.offsets, []);
  } finally {
    await replaceServer(server);
    await until(() => f.connections.length > 1);
    f.finish();
    await until(() => !proxy.isRunning());
    off();
  }
});

test("registry does not list on an endpoint changed during version probing", async () => {
  const status = globalThis.__piWorkerRegistry.servers.get(serverId);
  await until(() => !status.busy);
  const { probed, last, offline } = status;
  const gate = Promise.withResolvers();
  probeGate = gate.promise;
  const probes = count("probe"), lists = count("list");
  status.probed = undefined;
  status.last = -Infinity;
  try {
    await registry.listWorkerSessions();
    await until(() => count("probe") > probes);
    await replaceServer({ ...server, transport: "usb", usb: { device: "a".repeat(64), port: 18022 } });
    gate.resolve();
    await until(() => !status.busy);
    assert.equal(count("list"), lists);
    assert.equal(status.offline, true);
  } finally {
    gate.resolve();
    probeGate = undefined;
    await replaceServer(server);
    Object.assign(status, { probed, last, offline });
  }
});

test("prompt admission, invalid commands, retry UUID, stop and failed terminal order", async () => {
  const f = await fixture("completed");
  const proxy = getWorkerSessionProxy(f.ref);
  const events = [];
  const off = proxy.onEvent(e => events.push(e));
  const prompt = { type: "prompt", message: "ok" };
  const rejected = { code: "prompt_rejected", accepted: false };
  for (const patch of [{ message: 1 }, { message: " " }, { message: "a".repeat(262145) }, { streamingBehavior: "invalid" },
    { images: [{ data: "?", mimeType: "image/png" }] }]) await assert.rejects(proxy.send({ ...prompt, ...patch }), rejected);
  await assert.rejects(proxy.send({ type: "set_model" }), { status: 409 });
  f.rpc = () => ({ error: "private" });
  await assert.rejects(proxy.send(prompt), rejected);
  await assert.rejects(proxy.send({ type: "abort" }), /Worker stop failed/);
  const gate = Promise.withResolvers(), sends = [];
  f.rpc = async req => {
    if (req.action === "stop") return f.row;
    sends.push(req);
    if (sends.length === 1) return null;
    await gate.promise;
    Object.assign(f.row, { state: "running", runKey: randomUUID() });
    return f.row;
  };
  const images = [{ type: "image", mimeType: "image/png", data: "YQ==" }];
  const sending = proxy.send({ type: "prompt", images, requestId: "invalid" });
  assert.equal(proxy.runState().isPromptRunning, true);
  await assert.rejects(proxy.send(prompt), rejected);
  gate.resolve();
  await sending;
  await proxy.ready(2000);
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0], sends[1]);
  assert.deepEqual(sends[0].images, images);
  assert.match(sends[0].requestId, /^[a-f0-9-]{36}$/);
  const state = await proxy.send({ type: "get_state" });
  assert.deepEqual(state.model, { provider: "test", id: "org/model" });
  assert.ok(state.isRunning && state.isAgentRunActive && !state.isPromptRunning);
  // While a run is active the Worker refuses the send; the proxy asks it instead
  // of trusting its own flag, which lags a run that ended unwatched (real phone).
  const decide = f.rpc, before = requests.length;
  f.rpc = async req => req.action === "send" ? { error: "Task is still active" } : decide(req);
  await assert.rejects(proxy.send(prompt), rejected);
  assert.equal(requests.at(-1).action, "send");
  assert.ok(requests.length > before);
  f.rpc = decide;
  await proxy.send({ type: "abort" });
  assert.equal(requests.at(-1).action, "stop");
  f.event({ type: "agent_settled" });
  f.finish("stopped");
  await until(() => !proxy.isRunning());
  assert.deepEqual(events, [{ type: "agent_settled", aborted: true }, { type: "prompt_done", aborted: true }]);
  const requestId = randomUUID();
  await proxy.send({ ...prompt, requestId });
  assert.equal(sends[2].requestId, requestId);
  await proxy.ready(2000);
  f.finish("failed");
  await until(() => !proxy.isRunning());
  assert.deepEqual(events.slice(-3).map(e => e.type), ["prompt_error", "agent_settled", "prompt_done"]);
  assert.doesNotMatch(JSON.stringify(events), /private/);
  off();
});

test("steer and follow-up preserve the current run, cursor and in-flight events", async t => {
  const f = await fixture();
  const proxy = getWorkerSessionProxy(f.ref), events = [];
  const off = proxy.onEvent(event => events.push(event));
  const previousVersion = version;
  t.after(() => { off(); version = previousVersion; });
  await proxy.ready(2000);
  const { runKey } = f.row;
  const epoch = proxy.eventEpoch;
  const connection = f.connections[0];
  f.event({ type: "message_start", message: text("before") });
  await until(() => events.length === 1);
  const gate = Promise.withResolvers(), sent = [];
  f.rpc = async req => {
    sent.push(req);
    if (sent.length === 1) return null; // Response lost; retry the same request ID.
    await gate.promise;
    return { id: f.row.id, runKey };
  };
  version = "0.7.0";
  const sending = proxy.send({ type: "prompt", message: "steer me", streamingBehavior: "steer" });
  await until(() => sent.length === 2);
  f.event(delta(" during"));
  await until(() => proxy.streamingMessage?.content[0].text === "before during");
  gate.resolve();
  assert.deepEqual(await sending, { accepted: true, runKey });
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(sent[0].streamingBehavior, "steer");
  assert.equal(sent[0].expectedRunKey, runKey);
  const images = [{ type: "image", mimeType: "image/png", data: "YQ==" }];
  const requestId = randomUUID();
  assert.deepEqual(await proxy.send({ type: "prompt", images, requestId, streamingBehavior: "followUp" }), { accepted: true, runKey });
  assert.deepEqual(sent.at(-1).images, images);
  assert.equal(sent.at(-1).requestId, requestId);
  assert.equal(sent.at(-1).streamingBehavior, "followUp");
  assert.equal(registry.workerRow(f.ref).runKey, runKey);
  assert.equal(proxy.eventEpoch, epoch);
  assert.equal(proxy.streamingMessage.content[0].text, "before during");
  assert.equal(f.connections.length, 1);
  assert.equal(connection.child.killed, undefined);
  f.event(delta(" after"));
  await until(() => proxy.streamingMessage?.content[0].text === "before during after");
  const ack = Promise.withResolvers(), queued = Promise.withResolvers();
  f.rpc = async req => { queued.resolve(req); return ack.promise; };
  const pending = proxy.send({ type: "prompt", message: "one more", streamingBehavior: "followUp" });
  assert.equal((await queued.promise).expectedRunKey, runKey);
  f.finish();
  await until(() => !proxy.isRunning());
  ack.resolve({ id: f.row.id, runKey });
  assert.deepEqual(await pending, { accepted: true, runKey });
  assert.equal(proxy.isRunning(), false, "an acknowledgement after end never reopens the run");
  f.rpc = () => ({ error: "Task is no longer active" });
  await assert.rejects(proxy.send({ type: "prompt", message: "too late", streamingBehavior: "steer" }),
    { code: "prompt_rejected", accepted: false });
  assert.equal(f.connections.length, 1);
  assert.deepEqual(events.map(event => event.type), ["message_start", "message_update", "message_update", "agent_settled", "prompt_done"]);
});

test("a failed version check restores the draft only if neither attempt sent it", async () => {
  const f = await fixture();
  const proxy = getWorkerSessionProxy(f.ref);
  const prompt = { type: "prompt", message: "do not duplicate", streamingBehavior: "steer" };
  const actionsSince = n => requests.slice(n).map(req => req.action);
  let before = requests.length;
  scriptedProbes.push(null, null);
  await assert.rejects(proxy.send(prompt), { code: "prompt_rejected", accepted: false });
  assert.deepEqual(actionsSince(before), ["probe", "probe"]);

  f.rpc = () => null;
  for (const second of [null, { version: "0.6.0" }]) {
    before = requests.length;
    scriptedProbes.push({ version: "0.7.0" }, second);
    await assert.rejects(proxy.send(prompt), error => error.message === "Worker submission unconfirmed" && !("accepted" in error));
    assert.deepEqual(actionsSince(before), ["probe", "send", "probe"]);
    assert.equal(requests[before + 1].expectedRunKey, f.row.runKey);
  }
  before = requests.length;
  scriptedProbes.push({ version: "0.7.0" }, { version: "0.7.0" });
  let sends = 0;
  f.rpc = () => ++sends === 1 ? null : { error: "Worker run has changed" };
  await assert.rejects(proxy.send(prompt), error => error.message === "Worker submission unconfirmed" && !("accepted" in error));
  assert.deepEqual(actionsSince(before), ["probe", "send", "probe", "send"]);
  assert.deepEqual(requests[before + 1], requests[before + 3]);
});

test("a delayed old end cannot settle the next run while history is blocked", async () => {
  const f = await fixture();
  const proxy = getWorkerSessionProxy(f.ref), events = [];
  const off = proxy.onEvent(e => events.push(e));
  await proxy.ready(2000);
  const gate = Promise.withResolvers();
  f.beforeRead = () => gate.promise;
  f.append("1\n");
  f.finish();
  await until(() => f.offsets.length > 0);
  f.row.state = "running";
  f.row.runKey = randomUUID();
  const watcher = globalThis.__piWorkerRegistry.watchers.get(f.id);
  watcher.update({ ...registry.workerRow(f.ref), runKey: f.row.runKey });
  gate.resolve();
  await proxy.ready(2000);
  assert.equal(f.connections.length, 2);
  assert.ok(proxy.isRunning());
  assert.ok(!events.some(e => e.type === "prompt_done"));
  f.finish();
  await until(() => !proxy.isRunning());
  assert.equal(events.filter(e => e.type === "prompt_done").length, 1);
  off();
});

test("stale prior-run header and end after a send do not settle the accepted run", async () => {
  const f = await fixture("completed");
  const proxy = getWorkerSessionProxy(f.ref), events = [];
  const off = proxy.onEvent(e => events.push(e));
  const runKey = randomUUID();
  f.rpc = () => ({ ...f.row, state: "running", runKey });
  await proxy.send({ type: "prompt", message: "next" });
  await until(() => f.connections.length === 1);
  f.finish();
  await sleep(80);
  assert.ok(proxy.isRunning());
  assert.equal(events.length, 0);
  Object.assign(f.row, { runKey, state: "running" });
  await until(() => f.connections.length === 2);
  f.finish();
  await until(() => !proxy.isRunning());
  off();
});

test("a P1 cache refresh cannot erase P2 metadata or hide a local cache change", async () => {
  const f = await fixture("completed");
  const { id, repo, base, branch, model, state } = f.row;
  const legacy = { id, repo, base, branch, model, state };
  await rememberTasks(serverId, [legacy]);
  const cached = (await cachedTasks(serverId)).find(task => task.id === id);
  assert.equal(cached.runKey, f.row.runKey);
  assert.equal(cached.serverUpdatedAt, f.row.updatedAt);
  await rememberTasks(serverId, [{ ...f.row, title: "new", state: "running", runKey: randomUUID() }]);
  const row = (await registry.listWorkerSessions()).find(r => r.id === f.id);
  assert.equal(row.title, "new");
  assert.equal(row.state, "running");
});

test("an in-flight list cannot resurrect a completed proxy", async () => {
  const f = await fixture();
  const proxy = getWorkerSessionProxy(f.ref);
  const off = proxy.onEvent(() => {});
  await proxy.ready(2000);
  const gate = Promise.withResolvers();
  listGate = gate.promise;
  const status = globalThis.__piWorkerRegistry.servers.get(serverId);
  if (status) status.last = 0;
  const lists = count("list");
  await registry.listWorkerSessions();
  await until(() => count("list") > lists);
  f.finish();
  await until(() => !proxy.isRunning());
  gate.resolve();
  await until(() => !globalThis.__piWorkerRegistry.servers.get(serverId).busy);
  off();
  assert.equal(registry.workerRow(f.ref).state, "completed");
  assert.equal(proxy.isRunning(), false);
});

test("legacy send acknowledgement with no runKey still starts a live page at the snapshot", async () => {
  const f = await fixture("completed");
  const proxy = getWorkerSessionProxy(f.ref), events = [];
  const off = proxy.onEvent(e => events.push(e));
  f.rpc = () => {
    Object.assign(f.row, { state: "running", runKey: randomUUID() });
    f.streaming = text("partial");
    f.seq = 2;
    return { id: f.row.id, state: "running" };
  };
  await proxy.send({ type: "prompt", message: "next" });
  await proxy.ready(2000);
  f.finish();
  await until(() => !proxy.isRunning());
  off();
  assert.deepEqual(events.map(e => e.type), ["agent_start", "message_start", "agent_settled", "prompt_done"]);
});

test("real SSE joins mid-message, resumes before and after persistence and spans two rounds", async t => {
  const f = await fixture();
  const first = text("hello"), second = text("world"), third = text("again");
  const line = message => JSON.stringify({ type: "message", message }) + "\n";
  f.streaming = text("he");
  f.seq = 3;
  const proxy = getWorkerSessionProxy(f.ref);
  await proxy.ready(2000);
  const reader = createAgentEventStream(new Request("http://localhost/events"), f.id, Promise.resolve(proxy)).getReader();
  t.after(() => reader.cancel());
  const seen = [];
  async function receive(type) {
    let frame;
    do {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      const wire = new TextDecoder().decode(value);
      if (wire.startsWith("data: ")) frame = JSON.parse(wire.slice(6));
    } while (!frame);
    assert.equal(frame.type, type);
    if (frame.type === "message_end") seen.push(frame.message);
    return frame;
  }
  const { epoch, runState } = await receive("connected");
  assert.ok(runState.isAgentRunActive);
  assert.equal(epoch, proxy.eventEpoch);
  assert.deepEqual((await receive("message_start")).message, text("he"));
  f.event(delta("ll"));
  assert.equal((await receive("message_update")).assistantMessageEvent.delta, "ll");
  assert.deepEqual(proxy.streamingMessage, text("hell"));
  f.child.end();
  f.streaming = first;
  f.event(delta("o"), false);
  assert.equal((await receive("message_update")).assistantMessageEvent.delta, "o");
  assert.equal(f.connections[1].req.afterSeq, 4);
  assert.deepEqual(proxy.streamingMessage, first);
  assert.deepEqual(seen, []);
  f.append(line(first));
  await f.sync({ minBytes: f.file.length });
  assert.equal(proxy.visibleBytes(), 0);
  f.event({ type: "message_end", message: first });
  await receive("message_end");
  assert.equal(proxy.visibleBytes(), f.file.length);
  assert.deepEqual(seen, [first]);
  f.event({ type: "message_start", message: text("wo") });
  assert.deepEqual((await receive("message_start")).message, text("wo"));
  const before = f.file.length;
  f.append(line(second));
  f.streaming = null;
  f.event({ type: "message_end", message: second }, false);
  f.child.end();
  assert.equal(proxy.visibleBytes(), before);
  await receive("message_end");
  assert.equal(f.connections[2].req.afterSeq, 7);
  assert.equal(proxy.visibleBytes(), f.file.length);
  assert.deepEqual(seen, [first, second]);
  f.event({ type: "agent_end" });
  f.event({ type: "agent_settled" });
  await receive("agent_end");
  assert.equal(f.read(), line(first) + line(second));
  assert.ok(proxy.isRunning());
  f.finish();
  await receive("agent_settled");
  assert.equal((await receive("prompt_done")).aborted, false);
  const boundary = proxy.lastEventSeq;
  f.rpc = () => {
    Object.assign(f.row, { state: "running", runKey: randomUUID() });
    f.seq = 0;
    f.log = [];
    f.event({ type: "agent_start" }, false);
    return f.row;
  };
  await proxy.send({ type: "prompt", message: "go" });
  await receive("agent_start");
  assert.equal(proxy.eventEpoch, epoch);
  assert.equal(f.connections[3].req.afterSeq, 0);
  f.event({ type: "message_start", message: text("a") });
  await receive("message_start");
  f.append(line(third));
  f.event({ type: "message_end", message: third });
  await receive("message_end");
  assert.deepEqual(seen, [first, second, third]);
  f.finish();
  await receive("agent_settled");
  await receive("prompt_done");
  assert.deepEqual(f.read().trim().split("\n").map(line => JSON.parse(line).message), seen);
  assert.deepEqual(proxy.eventsSince(epoch, boundary).map(e => e.event.type),
    ["agent_start", "message_start", "message_end", "agent_settled", "prompt_done"]);
});
