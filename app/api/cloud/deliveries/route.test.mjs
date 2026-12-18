import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const serverId = randomUUID(), taskId = randomUUID(), deliveryId = randomUUID(), disabled = randomUUID();
const headers = { host: "localhost", "x-pi-cloud": "status" };
let root;
before(async () => {
  root = mkdtempSync(join(tmpdir(), "pi-delivery-route-"));
  process.env.PI_CODING_AGENT_DIR = root;
  const { saveServers } = await jiti.import("@/lib/cloud-servers.ts");
  await saveServers([{ id: serverId, name: "Fake", sshHost: "fake", enabled: true },
    { id: disabled, name: "Disabled", sshHost: "disabled", enabled: false }], "0");
});
after(() => rmSync(root, { recursive: true, force: true }));

const { execFile, spawn } = childProcess;
const pending = Promise.withResolvers(), started = Promise.withResolvers(), opened = [];
childProcess.execFile = (command, args, options, cb) => ({
  stdin: { on() {}, end(input) {
    started.resolve({ command, args, request: JSON.parse(input) });
    pending.promise.then(value => cb(null, JSON.stringify(value)));
  } },
});
childProcess.spawn = (command, args) => {
  opened.push({ command, args });
  const child = Object.assign(new EventEmitter(), { unref() {} });
  queueMicrotask(() => child.emit("spawn"));
  return child;
};
syncBuiltinESMExports();
after(() => {
  Object.assign(childProcess, { execFile, spawn });
  syncBuiltinESMExports();
});
const { GET, POST } = await jiti.import("./route.ts");
const base = "http://localhost/api/cloud/deliveries";
const get = (patch, extra) => GET(new Request(base + "?" + new URLSearchParams({ serverId, taskId, ...patch }),
  { headers: { ...headers, ...extra } }));
const post = (patch, extra) => POST(new Request(base, {
  method: "POST", headers: { ...headers, "content-type": "application/json", ...extra },
  body: JSON.stringify({ action: "download", serverId, taskId, deliveryId, path: "x.png", ...patch }),
}));

test("cloud guard, JSON, saved server, UUID and action checks precede any dispatch", async () => {
  for (const send of [get, post]) {
    for (const extra of [{ "x-pi-cloud": "" }, { "x-forwarded-for": "10.0.0.1" }, { origin: "https://example.org" }]) {
      assert.equal((await send({}, extra)).status, 403);
    }
    assert.equal((await send({ taskId: "../x" })).status, 400);
    assert.equal((await send({ serverId: "bad" })).status, 400);
    assert.equal((await send({ serverId: randomUUID() })).status, 404);
    assert.equal((await send({ serverId: disabled })).status, 404);
  }
  assert.equal((await post({}, { "content-type": "text/plain" })).status, 415);
  for (const patch of [{ path: "../x" }, { deliveryId: "a" }, { action: "run" }]) {
    assert.equal((await post(patch)).status, 400);
  }
  assert.equal((await post({})).status, 404);
  assert.equal((await post({ action: "reveal" })).status, 404);
});

test("POST starts background sync via lock-free JSON RPC, GET reports progress and old Workers", async () => {
  const { syncDeliveries } = await jiti.import("@/lib/cloud-delivery-sync.ts");
  assert.equal((await post({ action: "sync" })).status, 202);
  const work = syncDeliveries(serverId, taskId);
  try {
    const list = await get();
    assert.equal(list.headers.get("cache-control"), "no-store");
    assert.equal((await list.json()).syncing, true);
    const { command, args, request } = await started.promise;
    assert.equal(command, "ssh");
    assert.equal(args.at(-2), "fake");
    assert.doesNotMatch(args.at(-1), /flock/);
    assert.deepEqual(request, { action: "deliveries", id: taskId });
  } finally {
    pending.resolve({ error: "Invalid worker operation" });
    await work;
  }
  assert.equal((await (await get()).json()).workerOutdated, true);
});

test("reveal opens the saved delivery directory, ignoring any file supplied by the client", async () => {
  const { syncDeliveries } = await jiti.import("@/lib/cloud-delivery-sync.ts");
  const { deliveryDir } = await jiti.import("@/lib/cloud-delivery.ts");
  const { fileManagerPlatform, fileManagerCommand, windowsPathForWsl, wslDistroName } = await jiti.import("@/lib/open-in-file-manager.ts");
  const manifest = { id: deliveryId, taskId, version: 1, runKey: randomUUID(), createdAt: new Date().toISOString(),
    source: { branch: "main", head: "0".repeat(40), dirty: false }, items: [], skipped: [] };
  await syncDeliveries(serverId, taskId, { workerSSH: async () => ({ deliveries: [manifest] }) });
  assert.equal((await post({ action: "reveal" })).status, 200);
  const dir = deliveryDir(serverId, taskId, deliveryId);
  const distro = process.platform === "linux" && wslDistroName();
  assert.deepEqual(opened, [fileManagerCommand(fileManagerPlatform(), distro ? windowsPathForWsl(dir, distro) : dir)]);
});

test("remember stores only strict task summaries, served without a taskId or a Worker", async () => {
  const { sessionDir } = await jiti.import("@/lib/cloud-delivery.ts");
  const task = { id: taskId, repo: "owner/project", base: "main", branch: "feature/x", model: "provider/model", state: "running" };
  const remember = (tasks) => post({ action: "remember", taskId: undefined, deliveryId: undefined, path: undefined, tasks });
  const list = () => GET(new Request(base + "?serverId=" + serverId, { headers }));
  assert.equal((await remember([task])).status, 200);
  const file = join(sessionDir(serverId, taskId), "task.json");
  const saved = JSON.parse(readFileSync(file));
  assert.equal(new Date(saved.updatedAt).toISOString(), saved.updatedAt);
  assert.deepEqual(saved, { ...task, updatedAt: saved.updatedAt });
  assert.deepEqual(await (await list()).json(), { tasks: [saved] });
  for (const patch of [{ id: "../x" }, { repo: "x" }, { model: "bad" }, { branch: ".." }, { base: "" },
    { state: "unknown" }, { output: "private" }, { updatedAt: "yesterday" }]) {
    assert.equal((await remember([{ ...task, ...patch }])).status, 400);
    writeFileSync(file, JSON.stringify({ ...saved, ...patch }));
    assert.deepEqual(await (await list()).json(), { tasks: [] });
  }
});
