import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import * as ssh from "./worker-ssh.ts";

const root = mkdtempSync(join(tmpdir(), "pi-worker-ssh-"));
process.env.PI_CODING_AGENT_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const server = { id: randomUUID(), name: "Test", sshHost: "fake-host", enabled: true };
mkdirSync(join(root, "pi-web"));
writeFileSync(join(root, "pi-web", "cloud-servers.json"), JSON.stringify({ revision: randomUUID(), servers: [server] }));
const id = randomUUID();
const req = { action: "deliveryRead", id, deliveryId: randomUUID(), path: "out/图.png", offset: 2 };
const head = JSON.stringify({ ok: true, size: 5, sha256: "a".repeat(64) }) + "\n";
const body = Buffer.from([0, 255, 10]);

test("delivery actions require UUIDs, normalized paths and safe offsets", () => {
  assert.ok(ssh.validWorkerRequest({ action: "deliveries", id }));
  assert.ok(ssh.validWorkerRequest(req));
  assert.ok(!ssh.validWorkerRequest({ action: "deliveries", id: "no" }));
  for (const patch of [{ id: 1 }, { deliveryId: "bad" }, { path: "../a" }, { path: "x\\b" },
    ...[-1, 1.5, 2 ** 53, "1", null, undefined].map(offset => ({ offset }))]) {
    assert.ok(!ssh.validWorkerRequest({ ...req, ...patch }));
  }
});

function frame(chunks, code = 0, options = {}) {
  const bytes = [];
  const sink = new Writable({ write(chunk, _, cb) { bytes.push(chunk); cb(); } });
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill() { this.killed = true; this.stdout.destroy(); return true; },
  });
  let invocation;
  function spawn(...args) {
    invocation = args;
    setImmediate(() => {
      if (child.killed || !chunks) return;
      for (const chunk of chunks) child.stdout.write(chunk);
      child.stdout.end();
      child.emit("close", code);
    });
    return child;
  }
  const done = ssh.workerReadStream(server, req, sink, { ...options, spawn });
  return { done, child, sink, invocation, bytes };
}

test("split header plus binary payload, stdin JSON and hardened lock-free SSH", async () => {
  const run = frame([head.slice(0, 7), Buffer.concat([Buffer.from(head.slice(7)), body])]);
  await run.done;
  assert.deepEqual(Buffer.concat(run.bytes), body);
  assert.ok(run.sink.writableFinished);
  assert.deepEqual(JSON.parse(run.child.stdin.read()), req);
  const [command, args, opts] = run.invocation;
  assert.equal(command, "ssh");
  assert.deepEqual(args.slice(0, -1), ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
    "-oConnectTimeout=8", "-oForwardAgent=no", "-oForwardX11=no", "-oClearAllForwardings=yes",
    "-oPermitLocalCommand=no", "-oRemoteCommand=none", "-oControlMaster=no", "-oControlPath=none",
    "-oUpdateHostKeys=no", "-oCheckHostIP=no", "fake-host"]);
  assert.doesNotMatch(args.at(-1), /flock|图/);
  assert.ok(opts.windowsHide);
  const programData = Object.keys(process.env).find(key => /^programdata$/i.test(key));
  if (programData) assert.equal(opts.env[programData], process.env[programData], "Windows OpenSSH needs ProgramData");
  assert.ok(!("PI_CODING_AGENT_DIR" in opts.env));
});

test("reject error headers, invalid/oversize frames, short/long reads and failed exits", async () => {
  for (const [chunks, code] of [
    [['{"error":"private diagnostic"}\n']], [["not-json\n"]], [[" ".repeat(4097), head, body]],
    [[head.replace("aaaa", "zzzz"), body]], [[head, "ab"]], [[head, "abcd"]], [[head, body], 1], [[]],
  ]) {
    const run = frame(chunks, code);
    await assert.rejects(run.done, e => !e.message.includes("private diagnostic"));
  }
});

test("idle and abort stop the SSH child and close the sink", async () => {
  for (const abort of [false, true]) {
    const controller = new AbortController();
    const run = frame(null, 0, { signal: controller.signal, idleMs: abort ? 5000 : 20 });
    if (abort) controller.abort();
    await assert.rejects(run.done);
    assert.ok(run.child.killed);
    assert.ok(run.sink.destroyed);
  }
});
