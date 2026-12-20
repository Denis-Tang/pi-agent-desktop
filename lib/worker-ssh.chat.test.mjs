import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { EVENT_MAX_BYTES, encodeFrame } from "../worker/chat.mjs";
import { validWorkerRequest, workerFollow, workerHistoryRead } from "./worker-ssh.ts";

const id = randomUUID();
const root = mkdtempSync(join(tmpdir(), "pi-worker-chat-ssh-"));
process.env.PI_CODING_AGENT_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const server = { id: randomUUID(), name: "Test", sshHost: "fake-chat-test", enabled: true };
mkdirSync(join(root, "pi-web"));
writeFileSync(join(root, "pi-web", "cloud-servers.json"), JSON.stringify({ revision: randomUUID(), servers: [server] }));
const header = encodeFrame({ ok: true, protocol: 1, runKey: randomUUID(), seq: 0, bytes: 0, state: "running", streaming: null });
function fake(action, ...chunks) {
  return (command, args) => {
    assert.equal(command, "ssh");
    assert.doesNotMatch(args.at(-1), /flock/);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { this.stdout.destroy(); },
    });
    child.stdin.on("finish", () => {
      assert.equal(JSON.parse(child.stdin.read()).action, action);
      for (const chunk of chunks) child.stdout.write(chunk);
      if (chunks.length) { child.stdout.end(); child.emit("close", 0); }
    });
    return child;
  };
}

test("internal requests enforce paired resume fields and lowercase tail hashes", () => {
  for (const req of [{ action: "history", offset: 1 }, { action: "history", offset: 0, tailSha256: "b".repeat(64) },
    { action: "follow", afterSeq: 0 }, { action: "follow", runKey: id, afterSeq: -1 }]) {
    assert.equal(validWorkerRequest({ ...req, id }), false);
  }
});

test("history verifies the requested offset, split header and exact binary length", async () => {
  const read = (...chunks) => workerHistoryRead(server, { id, offset: 0 }, new PassThrough(), { spawn: fake("history", ...chunks) });
  const line = encodeFrame({ ok: true, size: 2, offset: 0, length: 2 });
  for (const data of ["bad\n", line + "a", line + "abc", encodeFrame({ ok: true, offset: 1, size: 1, length: 0 }),
    encodeFrame({ error: "private output" }), encodeFrame({ ok: true, reset: true, size: 0 }) + "x"]) {
    await assert.rejects(read(data), /^Error: Worker stream unavailable$/);
  }
  const sink = new PassThrough();
  const body = Buffer.from([255, 0]);
  await workerHistoryRead(server, { id, offset: 0 }, sink, { spawn: fake("history", line.slice(0, 4), line.slice(4), body) });
  assert.deepEqual(sink.read(), body);
  const reset = { ok: true, reset: true, size: 1 };
  const empty = new PassThrough();
  assert.deepEqual(await workerHistoryRead(server, { id, offset: 2, tailSha256: "a".repeat(64) }, empty,
    { spawn: fake("history", encodeFrame(reset)) }), reset);
  assert.equal(empty.read(), null);
});

test("follow rejects oversized, partial, malformed, headerless and idle streams", async () => {
  for (const chunks of [[header, Buffer.alloc(EVENT_MAX_BYTES + 4097)], [header + "bad\n"], [header + "{"],
    [encodeFrame({ hb: true })], [encodeFrame({ error: "private" })], []]) {
    await assert.rejects(workerFollow(server, { id }, () => {}, { spawn: fake("follow", ...chunks), idleMs: 50 }), /Worker stream unavailable/);
  }
});

test("failed end is terminal, never a raw error", async () => {
  const frames = [];
  await workerFollow(server, { id }, frame => frames.push(frame), {
    spawn: fake("follow", header.slice(0, 4), header.slice(4) + encodeFrame({ hb: true }),
      encodeFrame({ end: true, bytes: 8, state: "failed", error: "private" })),
  });
  assert.deepEqual(frames.map(f => f.kind), ["header", "heartbeat", "end"]);
  assert.deepEqual(frames.at(-1), { kind: "end", bytes: 8, state: "failed" });
});
