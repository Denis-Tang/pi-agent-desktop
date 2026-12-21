import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createJiti } from "jiti";
import { listUsbDevices, parseUsbDevices } from "./cloud-usb.ts";
import { parseServers, sshText, withWorkerTransport } from "./cloud-hosts.ts";
import { workerFollow, workerHistoryRead, workerReadStream, workerSSH } from "./worker-ssh.ts";

const frame = (serial, id, type = "USB", state = "DEVICE") => `device {\n  serial: "${serial}"\n  state: ${state}\n  model: "Test_Device"\n  connection_type: ${type}\n  transport_id: ${id}\n}\n`;
const fingerprint = parseUsbDevices(frame("test-device", 1))[0].device;
const usb = { device: fingerprint, port: 18022 };
const base = { id: randomUUID(), name: "Development", sshHost: "dev-box", enabled: true };
const setting = { ...base, transport: "usb", usb };

function settings(t, row = setting) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(os.tmpdir(), "pi-usb-test-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const file = join(dir, "pi-web", "cloud-servers.json");
  mkdirSync(join(dir, "pi-web"));
  const write = data => writeFileSync(file, JSON.stringify({ revision: randomUUID(), servers: [data] }));
  write(row);
  return write;
}

test("USB configuration is optional, strict and carries no ephemeral transport ID", () => {
  assert.deepEqual(parseServers([base]), [base]);
  assert.deepEqual(parseServers([setting]), [setting]);
  assert.deepEqual(parseServers([{ ...base, transport: "ssh" }]), [{ ...base, transport: "ssh" }]);
  for (const row of [{ ...base, transport: "usb" }, { ...base, transport: "ssh", usb }, { ...base, transport: "wifi" },
    { ...setting, usb: { ...usb, id: 7 } }, { ...setting, usb: { ...usb, port: "18022" } },
    { ...setting, usb: { ...usb, port: 65536 } }, { ...setting, usb: { ...usb, device: "adb-serial" } }]) {
    assert.equal(parseServers([row]), null);
  }
});

test("only ADB's explicit USB transport type is eligible; binding survives transport ID changes", () => {
  const rows = parseUsbDevices(frame("test-device", 8) + frame("test-device", 9, "SOCKET")
    + frame("plausible-usb-serial", 11, "SOCKET") + frame("other", 12, "USB", "UNAUTHORIZED"));
  assert.deepEqual(rows, [{ device: fingerprint, model: "Test Device", id: "8", ready: true }]);
  assert.deepEqual(parseUsbDevices(frame("test-device", 8) + frame("test-device", 9)), []);
});

async function fakeAdb(t) {
  t.mock.method(os, "networkInterfaces", () => assert.fail("USB must not query local IP interfaces"));
  const sockets = new Set(), adbCommands = [];
  let devices = frame("test-device", 42) + frame("test-device", 43, "SOCKET");
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let data = Buffer.alloc(0), stream = false;
    socket.on("data", chunk => {
      if (stream) { socket.write(chunk); return; }
      data = Buffer.concat([data, chunk]);
      while (data.length >= 4) {
        const length = parseInt(data.subarray(0, 4).toString(), 16);
        if (data.length < 4 + length) break;
        const command = data.subarray(4, 4 + length).toString();
        data = data.subarray(4 + length);
        adbCommands.push(command);
        if (command === "host:track-devices-proto-text") {
          // Fragment the status, but coalesce the frame length and body.
          socket.write("OK");
          setImmediate(() => socket.write("AY" + Buffer.byteLength(devices).toString(16).padStart(4, "0") + devices));
        } else if (command === "host:transport-id:42") socket.write("OKAY");
        else if (command === "tcp:18022") {
          stream = true;
          socket.write(Buffer.concat([Buffer.from("OKAY"), Buffer.from([255, 0, 1])]));
        } else socket.end("FAIL0000");
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const rawConnect = net.createConnection;
  t.mock.method(net, "createConnection", options => {
    assert.equal(options.host, "127.0.0.1");
    assert.equal(options.port, 5037);
    return rawConnect({ ...options, port: server.address().port });
  });
  syncBuiltinESMExports();
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { adbCommands, sockets, rawConnect, setDevices(value) { devices = value; } };
}

const windows = { skip: process.platform !== "win32" };

test("saved USB alias routes short and streaming traffic to the same selected ADB socket", windows, async t => {
  const write = settings(t);
  const adb = await fakeAdb(t);
  const checks = [];
  const goodConfig = "hostkeyalias pinned-dev\r\n";
  let config = goodConfig, sessionFailure;
  t.mock.method(childProcess, "execFile", (executable, args, _opts, cb) => {
    const stdin = new PassThrough();
    checks.push({ executable, args });
    setImmediate(() => {
      if (args.includes("-G")) return cb(null, config, "");
      if (sessionFailure) return cb(Object.assign(Error(), { code: 255 }), "", sessionFailure);
      const socket = adb.rawConnect({ host: "127.0.0.1", port: Number(args[args.indexOf("-p") + 1]) });
      socket.once("data", chunk => {
        assert.deepEqual(chunk, Buffer.from([255, 0, 1]));
        assert.equal(stdin.read().toString(), '{"action":"probe"}');
        socket.end();
        cb(null, '{"installed":true}', "");
      });
      socket.once("error", err => cb(err, "", ""));
    });
    return { stdin };
  });
  syncBuiltinESMExports();
  assert.deepEqual(await listUsbDevices(AbortSignal.timeout(1000)), [{ device: fingerprint, model: "Test Device" }]);
  const noLan = () => assert.fail("USB must not verify LAN candidates");
  const short = () => withWorkerTransport(setting, "probe", undefined, noLan,
    ({ args, executable }) => sshText(args, '{"action":"probe"}', 2000, undefined, executable));
  assert.deepEqual(JSON.parse((await short()).value), { installed: true });
  const ssh = checks.at(-1);
  assert.match(ssh.executable, /System32[\\/]OpenSSH[\\/]ssh\.exe$/i);
  for (const opt of ["-oHostName=127.0.0.1", "-oHostKeyAlias=pinned-dev", "-oStrictHostKeyChecking=yes",
    "-oProxyCommand=none", "-oCanonicalizeHostname=no", "-oUpdateHostKeys=no"]) assert.ok(ssh.args.includes(opt), opt);
  assert.equal(ssh.args.at(-2), base.sshHost);
  assert.deepEqual(adb.adbCommands, ["host:track-devices-proto-text", "host:track-devices-proto-text", "host:transport-id:42", "tcp:18022"]);

  // Streams retain the same saved server snapshot, independent of Worker RPC input.
  const stop = new AbortController();
  let port;
  const streamed = await withWorkerTransport(setting, "stream", stop.signal, noLan, async ({ args }) => {
    port = Number(args[args.indexOf("-p") + 1]);
    const socket = adb.rawConnect({ host: "127.0.0.1", port });
    assert.deepEqual((await once(socket, "data"))[0], Buffer.from([255, 0, 1]));
    const input = Buffer.from([0, 2, 130, 255]);
    for (let i = 0; i < 5; i++) {
      socket.write(input);
      assert.deepEqual((await once(socket, "data"))[0], input);
    }
    const closed = once(socket, "close");
    stop.abort();
    await closed;
    return "cleaned up";
  });
  assert.equal(streamed.value, "cleaned up");
  await assert.rejects(once(adb.rawConnect({ host: "127.0.0.1", port }), "connect"), { code: "ECONNREFUSED" });

  sessionFailure = "Host key verification failed.";
  await assert.rejects(short(), { issue: "host-key" });
  assert.equal(checks.filter(call => !call.args.includes("-G")).length, 2);
  config = "hostkeyalias none\r\n";
  await assert.rejects(short(), { issue: "usb-host-key-alias" });
  config = goodConfig;
  adb.setDevices(frame("test-device", 42, "SOCKET") + frame("not-selected", 55));
  await assert.rejects(short(), { issue: "usb-device" });
  assert.equal(checks.filter(call => !call.args.includes("-G")).length, 2, "disconnected USB never attempts network SSH");
  write({ ...setting, enabled: false });
  await assert.rejects(short(), /server settings changed/);
});

test("all Worker data paths reject a replaced saved endpoint before spawning SSH", async t => {
  const write = settings(t);
  const noProcess = () => assert.fail("stale endpoint must not spawn SSH");
  t.mock.method(childProcess, "execFile", noProcess);
  syncBuiltinESMExports();
  const id = randomUUID();
  const mutations = [
    { ...setting, id: randomUUID() }, // Different server takes over the same alias.
    { ...setting, sshHost: "replacement" },
    { ...base, transport: "ssh" },
    { ...setting, usb: { ...usb, device: "b".repeat(64) } },
    { ...setting, usb: { ...usb, port: 8022 } },
    { ...setting, enabled: false },
  ];
  for (const changed of mutations) {
    write(changed);
    const mismatch = { name: "Error", message: /server settings changed/ };
    await assert.rejects(workerSSH(setting, { action: "send", id, prompt: "never send" }), mismatch);
    await assert.rejects(workerHistoryRead(setting, { id, offset: 0 }, new PassThrough(), { spawn: noProcess }), mismatch);
    await assert.rejects(workerFollow(setting, { id }, noProcess, { spawn: noProcess }), mismatch);
    await assert.rejects(workerReadStream(setting, { action: "deliveryRead", id, deliveryId: randomUUID(), path: "demo.png", offset: 0 },
      new PassThrough(), { size: 0, sha256: "a".repeat(64), spawn: noProcess }), mismatch);
  }
});

test("USB route preflight cannot authorize a start on a changed endpoint", windows, async t => {
  const write = settings(t);
  await fakeAdb(t);
  const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
  const { POST } = await jiti.import("../app/api/_cloud/worker/route.ts");
  let replacement;
  const actions = [];
  t.mock.method(childProcess, "execFile", (exe, args, _opts, cb) => {
    const stdin = new PassThrough();
    stdin.once("finish", () => {
      if (!exe.endsWith("ssh.exe")) assert.fail("Must never fall back to network ssh");
      if (args.includes("-G")) return cb(null, "hostkeyalias verified\r\n", "");
      const request = JSON.parse(stdin.read());
      actions.push(request.action);
      if (request.action === "probe") {
        assert.equal(request.versionOnly, true);
        write(replacement);
      }
      cb(null, JSON.stringify(request.action === "probe" ? { version: "0.6.0" } : { id: request.id }), "");
    });
    return { stdin };
  });
  syncBuiltinESMExports();
  const start = () => POST(new Request("http://localhost/api/cloud/worker", {
    method: "POST", headers: { host: "localhost", "x-pi-cloud": "status", "content-type": "application/json" },
    body: JSON.stringify({ serverId: base.id, action: "start", id: randomUUID(), workspaceKind: "folder",
      repo: `pi-workspace/${randomUUID()}`, model: "fixture/model", prompt: "stay on USB" }),
  }));
  for (replacement of [base, { ...setting, id: randomUUID() }, { ...setting, sshHost: "new-name" },
    { ...setting, usb: { ...usb, port: 8022 } }, { ...setting, usb: { ...usb, device: "b".repeat(64) } }]) {
    write(setting);
    const reply = await start();
    assert.equal(reply.status, 409);
    assert.equal((await reply.json()).code, "server_endpoint_changed");
    assert.deepEqual(actions.splice(0), ["probe"]);
  }
  write(setting);
  replacement = { ...setting, name: "Local display name only" };
  assert.equal((await start()).status, 200);
  assert.deepEqual(actions, ["probe", "start"]);
});
