// End to end across both halves of P1 without SSH: the real Worker
// (worker/deliver.mjs + worker/main.mjs) packages outputs, and the real desktop
// client (workerReadStream frame parser + cloud-delivery-sync) downloads,
// verifies and serves them. Only `ssh host cmd` is replaced by running
// worker/main.mjs locally with HOME pointing at a fake server home.
import assert from "node:assert/strict";
import { execFileSync, spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const root = mkdtempSync(join(tmpdir(), "pi-delivery-e2e-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const serverHome = join(root, "server"), agentDir = join(root, "desktop");
process.env.PI_CODING_AGENT_DIR = agentDir;
const main = fileURLToPath(new URL("../worker/main.mjs", import.meta.url));
const env = Object.fromEntries(["PATH", "SystemRoot", "LANG"].filter(k => process.env[k]).map(k => [k, process.env[k]]));

// What `ssh host <command>` does, minus the network: same stdin/stdout contract.
const localSpawn = () => nodeSpawn(process.execPath, [main], {
  env: { ...env, HOME: serverHome, USERPROFILE: serverHome }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
async function localWorkerSSH(_host, req) {
  const out = execFileSync(process.execPath, [main], { input: JSON.stringify(req),
    env: { ...env, HOME: serverHome, USERPROFILE: serverHome }, timeout: 15000 });
  return JSON.parse(out.toString());
}

test("a real Worker delivery is downloaded, verified and served by the real desktop client", async () => {
  const { createDelivery, discoverOutputs } = await import("../worker/deliver.mjs");
  const { workerReadStream } = await jiti.import("@/lib/worker-ssh.ts");
  const { saveServers } = await jiti.import("@/lib/cloud-servers.ts");
  const { syncDeliveries, readDeliveries, deliveryFilePath } = await jiti.import("@/lib/cloud-delivery-sync.ts");

  const serverId = randomUUID(), taskId = randomUUID(), runKey = randomUUID();
  await saveServers([{ id: serverId, name: "Local fake", sshHost: "fake-host", enabled: true }], "0");
  const taskDir = join(serverHome, ".pi-worker", "tasks", taskId), repo = join(taskDir, "repo");
  mkdirSync(join(repo, "renders"), { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: repo, env: { ...env, HOME: serverHome,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" } });
  git("init", "-q");
  // A real task is a GitHub clone, so HEAD exists.
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(70_000, 7)]);
  const wav = Buffer.alloc(150_000, 3);
  writeFileSync(join(repo, "renders", "map.png"), png);
  writeFileSync(join(repo, "wind.wav"), wav);

  const discovered = await discoverOutputs(repo, { since: 0, branch: "feat/map" });
  const manifest = await createDelivery(taskDir, repo, { taskId, runKey, title: "Map v1", discovered, source: discovered.source });
  assert.deepEqual(manifest.items.map(i => i.path).sort(), ["renders/map.png", "wind.wav"]);

  // Drop the link after ~60 KB of the first wind.wav transfer, the way a dead
  // SSH connection ends: stdout closes early and ssh exits 255.
  const droppingSpawn = () => {
    const real = localSpawn(), fake = new EventEmitter(), stdout = new PassThrough();
    let seen = 0, dropped = false;
    real.stdout.on("data", chunk => {
      if (dropped) return;
      const room = 60_000 - seen;
      seen += chunk.length;
      stdout.write(chunk.subarray(0, Math.max(room, 0)));
      if (seen >= 60_000) { dropped = true; stdout.end(); real.kill(); setImmediate(() => fake.emit("close", 255)); }
    });
    real.on("close", code => { if (!dropped) { stdout.end(); fake.emit("close", code); } });
    return Object.assign(fake, { stdin: real.stdin, stderr: real.stderr, stdout, kill: () => real.kill() });
  };
  let interrupted = false;
  const flakyRead = (host, req, sink, opts) => {
    const drop = !interrupted && req.path === "wind.wav";
    if (drop) interrupted = true;
    return workerReadStream(host, req, sink, { ...opts, spawn: drop ? droppingSpawn : localSpawn });
  };
  const deps = { workerSSH: localWorkerSSH, workerReadStream: flakyRead };
  await syncDeliveries(serverId, taskId, deps);
  assert.ok(interrupted, "the first wind.wav transfer was cut off");
  const afterDrop = await readDeliveries(serverId, taskId);
  assert.equal(afterDrop.deliveries[0].items["wind.wav"].state, "failed");
  await syncDeliveries(serverId, taskId, deps);

  const view = await readDeliveries(serverId, taskId);
  assert.equal(view.deliveries.length, 1);
  assert.deepEqual(Object.values(view.deliveries[0].items).map(s => s.state), ["saved", "saved"]);
  for (const [path, bytes] of [["renders/map.png", png], ["wind.wav", wav]]) {
    const file = await deliveryFilePath(serverId, taskId, manifest.id, path);
    assert.ok(file, path);
    assert.deepEqual(readFileSync(file), bytes, path);
  }

  // The server goes away: what was saved stays readable offline.
  rmSync(join(serverHome, ".pi-worker"), { recursive: true, force: true });
  const offlineDeps = { workerSSH: async () => { throw new Error("ssh: connect timed out"); }, workerReadStream: flakyRead };
  await syncDeliveries(serverId, taskId, offlineDeps);
  const offline = await readDeliveries(serverId, taskId);
  assert.equal(offline.offline, true);
  assert.ok(await deliveryFilePath(serverId, taskId, manifest.id, "wind.wav"));
});
