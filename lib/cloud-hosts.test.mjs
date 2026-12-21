import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createJiti } from "jiti";
import { sshOptions } from "./cloud-hosts.ts";
import { workerReadStream, workerSSH as requestWorker } from "./worker-ssh.ts";

const alias = "phone", serverId = randomUUID();
const server = { id: serverId, name: "Phone", sshHost: alias, enabled: true };
const workerSSH = (host, request, signal) => requestWorker({ ...server, sshHost: host }, request, signal);
const original = "192.168.1.100", moved = "192.168.1.105";
const refused = "ssh: connect to host 192.168.1.100 port 8022: Connection refused";
const mismatch = "WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.";
const auth = "dev@phone: Permission denied (publickey).";
const request = { action: "list", serverId };
const target = args => args.find(arg => arg.startsWith("-oHostName="))?.split("=")[1];

function fixture(t) {
  const dir = mkdtempSync(join(os.tmpdir(), "pi-hosts-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const web = join(dir, "pi-web");
  mkdirSync(web);
  writeFileSync(join(web, "cloud-servers.json"), JSON.stringify({ revision: randomUUID(),
    servers: [server] }));
  const file = join(web, "cloud-hosts.json");
  const f = {
    config: "hostname " + original + "\r\nport 8022\r\nhostkeyalias phone-key\r\n",
    open: new Set([moved]), failures: new Map([[undefined, refused]]),
    calls: [], tcp: [], peak: 0, file,
    cache: () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {},
    seed: (address, patch = {}) => writeFileSync(file, JSON.stringify({
      [serverId]: { address, port: 8022, verifiedAt: new Date().toISOString(), ...patch },
    })),
  };
  t.mock.method(os, "networkInterfaces", () => ({ wifi: [{ family: "IPv4", address: "192.168.1.9", internal: false }] }));
  let active = 0;
  t.mock.method(net, "createConnection", ({ host, port }) => {
    assert.equal(port, 8022);
    f.tcp.push(host);
    f.peak = Math.max(f.peak, ++active);
    const socket = Object.assign(new EventEmitter(), {
      setTimeout(ms) { assert.ok(ms > 0 && ms <= 800); return socket; },
      destroy() { if (!socket.destroyed) active--; socket.destroyed = true; },
    });
    if (f.stall) return socket;
    setImmediate(() => { if (!socket.destroyed) socket.emit(f.open.has(host) ? "connect" : "error"); });
    return socket;
  });
  t.mock.method(childProcess, "execFile", (cmd, args, options, cb) => {
    assert.equal(cmd, "ssh");
    assert.equal(options.env.PI_CODING_AGENT_DIR, undefined);
    const stdin = new PassThrough();
    const address = target(args);
    setImmediate(() => {
      const input = stdin.read()?.toString();
      f.calls.push({ args, address, input });
      if (args.includes("-G")) return cb(null, f.config, "");
      if (args.at(-1).includes("pi-cloud-ssh-v1")) return cb(null, "pi-cloud-ssh-v1\n", "");
      const stderr = f.failures.get(address);
      if (f.dropAfterProbe && address === moved) f.failures.set(moved, refused);
      cb(stderr ? Object.assign(new Error(), { code: f.code ?? 255 }) : null,
        stderr ? (f.partial ?? "") : '{"installed":true,"rediscoveredAddress":"fake","sshIssue":"fake"}', stderr ?? "");
    });
    return { stdin };
  });
  syncBuiltinESMExports();
  return f;
}

test("pre-banner refusals as printed by Windows OpenSSH and Git's ssh count as connection failures", async () => {
  const { sshFailure, HostIssue } = await import("./cloud-hosts.ts");
  // Real stderr from 2026-12-18, when the phone's DHCP address moved: Windows
  // OpenSSH 9.5 accepts the non-blocking connect, then fails on its first write.
  for (const stderr of [
    "kex_exchange_identification: write: Connection refused",
    "kex_exchange_identification: write: Connection refused\r\nConnection reset by 192.168.1.103 port 8022",
    "kex_exchange_identification: read: Connection refused",
    "banner exchange: Connection to 192.168.1.103 port 8022: Connection refused",
  ]) {
    const failure = sshFailure(255, stderr, false);
    assert.equal(failure.constructor.name, "ConnectionFailure", stderr);
  }
  assert.ok(sshFailure(255, mismatch, false) instanceof HostIssue);
  assert.equal(sshFailure(255, "kex_exchange_identification: write: Connection refused", true).constructor.name, "Error",
    "output already received: never treat as pre-banner");
});

test("drift verifies only open hosts with the original alias and hardened options before replaying the RPC", async t => {
  const f = fixture(t);
  f.open.add("192.168.1.2");
  f.failures.set("192.168.1.2", mismatch);
  const result = await workerSSH(alias, request);
  assert.equal(result.rediscoveredAddress, moved);
  assert.ok(f.peak > 0 && f.peak <= 16);
  assert.ok(!f.tcp.includes(original) && !f.tcp.includes("192.168.1.9"));
  assert.ok(f.calls.some(c => c.args.includes("-G") && c.args.at(-1) === alias));
  const probes = f.calls.filter(c => c.address);
  assert.deepEqual(probes.map(c => c.address), ["192.168.1.2", moved, moved]);
  for (const { args } of probes) {
    assert.equal(args.at(-2), alias);
    for (const opt of f.calls[0].args.slice(0, -2)) assert.ok(args.includes(opt), opt);
    for (const opt of ["-oStrictHostKeyChecking=yes", "-oBatchMode=yes", "-oUpdateHostKeys=no"]) assert.ok(args.includes(opt));
  }
  assert.deepEqual(probes.map(c => JSON.parse(c.input).action), ["probe", "probe", "list"]);
  const entry = f.cache()[serverId];
  assert.deepEqual(entry, { address: moved, port: 8022, verifiedAt: new Date(entry.verifiedAt).toISOString() });
  f.calls.length = 0;
  await workerSSH(alias, { action: "deliveries", id: randomUUID() });
  assert.deepEqual(f.calls.filter(c => !c.args.includes("-G")).map(c => c.address), [moved]);
});

test("host-key and authentication failures, ambiguous disconnects and mixed diagnostics never trigger discovery", async t => {
  const f = fixture(t);
  for (const message of [mismatch, auth, "Connection closed by 192.168.1.100 port 8022", auth + "\n" + refused, mismatch + "\n" + refused]) {
    f.failures.set(undefined, message);
    await assert.rejects(workerSSH(alias, request), message.includes("Host key") ? /host key/i : /SSH/);
  }
  f.failures.set(undefined, refused);
  f.code = 1;
  await assert.rejects(workerSSH(alias, request));
  f.code = 255;
  f.partial = "partial";
  await assert.rejects(workerSSH(alias, request));
  assert.equal(f.tcp.length, 0);
});

test("public, foreign, DNS and malformed targets do not sweep, missing HostKeyAlias explains recovery", async t => {
  const f = fixture(t);
  for (const ip of ["8.8.8.8", "192.168.2.4", "phone.local", "192.168.1.256", "::1"]) {
    f.config = "hostname " + ip + "\nport 8022\nhostkeyalias key";
    await assert.rejects(workerSSH(alias, request));
  }
  f.config = "hostname " + original + "\nport 8022\n";
  await assert.rejects(workerSSH(alias, request), /HostKeyAlias/);
  assert.equal(f.tcp.length, 0);
});

test("cached connection failure is evicted, concurrent RPCs share discovery and still run individually", async t => {
  const f = fixture(t);
  f.seed("192.168.1.103");
  f.failures.set("192.168.1.103", "kex_exchange_identification: Connection closed by remote host");
  await Promise.all([workerSSH(alias, request), workerSSH(alias, request)]);
  assert.equal(f.cache()[serverId].address, moved);
  assert.equal(f.tcp.filter(x => x === moved).length, 1);
  assert.equal(f.calls.filter(c => c.address === moved && JSON.parse(c.input).action === "list").length, 2);
  f.failures.set(moved, "ssh: connect to host 192.168.1.105 port 8022: No route to host");
  f.open.clear();
  await assert.rejects(workerSSH(alias, request));
  assert.deepEqual(f.cache(), {});
});

test("an unverified candidate is never cached and a cached key mismatch never falls back", async t => {
  const f = fixture(t);
  f.failures.set(moved, mismatch);
  await assert.rejects(workerSSH(alias, request));
  assert.deepEqual(f.cache(), {});
  f.seed(moved);
  f.tcp.length = 0;
  await assert.rejects(workerSSH(alias, request), /host key/i);
  assert.equal(f.tcp.length, 0);
});

test("invalid, stale and foreign cache entries cannot inject HostName arguments", async t => {
  const f = fixture(t);
  f.failures.clear();
  for (const value of ["192.168.1.2 -oProxyCommand=x", "192.168.1.01", "192.168.1.256", "127.0.0.1", "192.168.2.8", "name", "::1"]) {
    if (!net.isIPv4(value)) assert.throws(() => sshOptions(alias, "probe", value), /Invalid SSH address/);
    f.seed(value);
    await workerSSH(alias, request);
  }
  for (const patch of [{ port: 22 }, { verifiedAt: "bad" }, { extra: true }]) {
    f.seed(moved, patch);
    await workerSSH(alias, request);
  }
  assert.ok(f.calls.every(c => !c.address));
  assert.equal(f.tcp.length, 0);
});

test("a stream may rediscover before the first byte and reuse the verified override", async t => {
  const f = fixture(t);
  const attempts = [], sha256 = "a".repeat(64);
  const req = { action: "deliveryRead", id: randomUUID(), deliveryId: randomUUID(), path: "x.png", offset: 0 };
  function spawn(cmd, args) {
    assert.equal(cmd, "ssh");
    const address = target(args);
    attempts.push(address);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
    });
    setImmediate(() => {
      child.stderr.end(address ? "" : refused);
      child.stdout.end(address ? JSON.stringify({ ok: true, size: 2, sha256 }) + "\nok" : "");
      setImmediate(() => child.emit("close", address ? 0 : 255));
    });
    return child;
  }
  for (let i = 0; i < 2; i++) {
    const sink = new PassThrough();
    await workerReadStream(server, req, sink, { size: 2, sha256, spawn });
    assert.equal(sink.read().toString(), "ok");
  }
  assert.deepEqual(attempts, [undefined, moved, moved]);
  assert.equal(f.cache()[serverId].address, moved);
});

test("the 15s budget closes stalled TCP sockets without starting any probe", async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.stall = true;
  const pending = assert.rejects(workerSSH(alias, request));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.tcp.length, 16);
  t.mock.timers.tick(15000);
  await pending;
  assert.equal(f.calls.filter(c => c.address).length, 0);
});

test("the local Worker API reports only transport-verified addresses and safe SSH hints", async t => {
  const f = fixture(t);
  const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
  const { POST } = await jiti.import("../app/api/_cloud/worker/route.ts");
  const { GET } = await jiti.import("../app/api/_cloud/status/route.ts");
  const headers = { host: "localhost", "x-pi-cloud": "status", "content-type": "application/json" };
  const probe = async () => {
    const response = await POST(new Request("http://localhost/api/cloud/worker", {
      method: "POST", headers, body: JSON.stringify({ action: "probe", serverId }),
    }));
    return response.json();
  };
  f.failures.clear();
  assert.deepEqual(await probe(), { installed: true });
  f.failures.set(undefined, mismatch + "\nprivate info");
  const issue = await probe();
  assert.equal(issue.sshIssue, "host-key");
  assert.doesNotMatch(JSON.stringify(issue), /private/);
  f.failures.set(undefined, "ssh: connect to host 192.168.1.100 port 8022: Connection timed out");
  const config = f.config;
  f.config = config.replace("hostkeyalias phone-key", "hostkeyalias none");
  assert.equal((await probe()).sshIssue, "missing-alias");
  f.config = config;
  assert.equal((await probe()).rediscoveredAddress, moved);
  const status = await GET(new Request("http://localhost/api/cloud/status?server=" + serverId, { headers }));
  assert.equal((await status.json()).online, true);
  assert.equal(f.calls.at(-1).address, moved);
});

test("cancelling a waiting RPC stops its discovery without retrying the operation", async t => {
  const f = fixture(t);
  const stop = new AbortController();
  const pending = assert.rejects(workerSSH(alias, request, stop.signal), { name: "AbortError" });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.tcp.length, 16);
  stop.abort();
  await pending;
  assert.equal(f.calls.filter(c => c.address).length, 0);
  assert.deepEqual(f.cache(), {});
});

test("one caller can cancel while another still uses the shared discovery", async t => {
  const f = fixture(t);
  const stop = new AbortController();
  const cancelled = assert.rejects(workerSSH(alias, request, stop.signal), { name: "AbortError" });
  const other = workerSSH(alias, request);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  stop.abort();
  await cancelled;
  assert.equal((await other).rediscoveredAddress, moved);
  assert.equal(f.tcp.filter(x => x === moved).length, 1);
  assert.equal(f.calls.filter(c => c.address === moved && JSON.parse(c.input).action === "list").length, 1);
});

test("a verified address that drops before the retry is evicted without looping", async t => {
  const f = fixture(t);
  f.dropAfterProbe = true;
  await assert.rejects(workerSSH(alias, request));
  assert.deepEqual(f.cache(), {});
  assert.equal(f.tcp.filter(x => x === moved).length, 1);
});
