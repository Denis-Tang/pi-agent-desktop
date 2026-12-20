import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { createJiti } from "jiti";

const dir = mkdtempSync(join(tmpdir(), "pi-cloud-settings-"));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PI_WEB_DISABLE_MCP = "1";
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const servers = await jiti.import("../servers/route.ts");
const status = await jiti.import("./route.ts");
const { parseProbe, honorControllerOptions } = await jiti.import("../../../../lib/cloud-servers.ts");
const row = { id: randomUUID(), name: "ARM server", sshHost: "test-device", enabled: false };
function request(body, extra = {}, path = "servers") {
  return new Request(`http://localhost/api/cloud/${path}`, {
    method: body ? "PUT" : "GET", body: body && JSON.stringify(body),
    headers: { host: "localhost", "x-pi-cloud": "status", "content-type": "application/json", ...extra },
  });
}

test("settings, reads and probes require deliberate local requests", async () => {
  for (const h of [{ "x-pi-cloud": "" }, { "x-forwarded-for": "10.0.0.1" }, { origin: "https://example.org" }]) {
    assert.equal((await servers.GET(request(null, h))).status, 403);
    assert.equal((await servers.GET(request(null, h, "servers?usb=devices"))).status, 403);
    assert.equal((await servers.PUT(request({ revision: "0", servers: [] }, h))).status, 403);
    assert.equal((await status.GET(request(null, h, "status"))).status, 403);
  }
  assert.equal((await servers.PUT(request({}, { "content-type": "text/plain" }))).status, 415);
});

test("no CLI flags, duplicate aliases, keys, or invalid names reach storage", async () => {
  for (const patch of [{ sshHost: "-V" }, { sshHost: "foo\nbar" }, { sshHost: "a:b" },
    { sshHost: "a@b" }, { name: " " }, { password: "unexpected" }, { id: "other" }, { enabled: "no" }]) {
    assert.equal((await servers.PUT(request({ revision: "0", servers: [{ ...row, ...patch }] }))).status, 400);
  }
  const duplicate = { ...row, id: randomUUID(), name: "two", sshHost: "Test-Device" };
  assert.equal((await servers.PUT(request({ revision: "0", servers: [row, duplicate] }))).status, 400);
});

test("native registry without MCP: atomic edit, stale revision, disabled/removed target", async () => {
  const initial = await (await servers.GET(request())).json();
  assert.deepEqual(initial.servers, []);
  const body = { revision: initial.revision, servers: [row] };
  const results = await Promise.all([servers.PUT(request(body)), servers.PUT(request(body))]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const saved = await (await servers.GET(request())).json();
  assert.deepEqual(saved.servers, [row]);
  const probe = () => status.GET(request(null, {}, `status?server=${row.id}`));
  assert.equal((await probe()).status, 503);
  const usb = { ...row, transport: "usb", usb: { device: "a".repeat(64), port: 18022 } };
  const network = { ...row, id: randomUUID(), name: "Network", sshHost: "second-device" };
  const changed = await servers.PUT(request({ ...saved, servers: [usb, network] }));
  assert.equal(changed.status, 200);
  assert.deepEqual((await (await servers.GET(request())).json()).servers, [usb, network]);
  assert.equal((await servers.PUT(request({ ...await changed.json(), servers: [] }))).status, 200);
  assert.equal((await probe()).status, 503);
  const path = join(dir, "pi-web", "cloud-servers.json");
  writeFileSync(path, "{invalid");
  assert.equal((await servers.PUT(request(body))).status, 500);
  assert.equal(readFileSync(path, "utf8"), "{invalid");
});

test("probe distinguishes SSH, worker, VPN and Docker policy without leaking remote data", () => {
  const ssh = "pi-cloud-ssh-v1\n";
  assert.equal(parseProbe("login failed").online, false);
  assert.deepEqual(parseProbe(ssh), { online: true, worker: false, vpn: false, debian: false, docker: false });
  const payload = { health: { vpn_verified: false }, debian: { online: true },
    docker: { online: true, policy_block: "unverified" }, tasks: [{ id: "not for the UI" }] };
  assert.deepEqual(parseProbe(ssh + JSON.stringify(payload)),
    { online: true, worker: true, vpn: false, debian: true, docker: false });
});

test("Windows requires an explicitly configured absolute Python controller, never a developer fallback", { skip: process.platform !== "win32" }, t => {
  const previous = process.env.PI_WEB_CLOUD_CONTROLLER;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_CLOUD_CONTROLLER;
    else process.env.PI_WEB_CLOUD_CONTROLLER = previous;
  });
  delete process.env.PI_WEB_CLOUD_CONTROLLER;
  assert.throws(honorControllerOptions, /Cloud tasks require/);
  for (const invalid of ["cloud.py", join(dir, "cloud.exe")]) {
    process.env.PI_WEB_CLOUD_CONTROLLER = invalid;
    assert.throws(honorControllerOptions, /Cloud tasks require/);
  }
  const controller = join(dir, "控制器.py");
  process.env.PI_WEB_CLOUD_CONTROLLER = controller;
  assert.equal(honorControllerOptions().controller, controller);
});

test("Windows honor-dev reports a local controller setup failure, not confirmed SSH downtime", { skip: process.platform !== "win32" }, async t => {
  const previous = process.env.PI_WEB_CLOUD_CONTROLLER;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_CLOUD_CONTROLLER;
    else process.env.PI_WEB_CLOUD_CONTROLLER = previous;
  });
  mkdirSync(join(dir, "pi-web"), { recursive: true });
  writeFileSync(join(dir, "pi-web", "cloud-servers.json"), JSON.stringify({
    revision: randomUUID(), servers: [{ ...row, sshHost: "honor-dev", enabled: true }],
  }));
  for (const [controller, controllerIssue] of [[undefined, "not-configured"], [join(dir, "missing.py"), "unavailable"]]) {
    if (controller === undefined) delete process.env.PI_WEB_CLOUD_CONTROLLER;
    else process.env.PI_WEB_CLOUD_CONTROLLER = controller;
    const response = await status.GET(request(null, {}, `status?server=${row.id}`));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { online: false, worker: false, vpn: false, debian: false, docker: false, controllerIssue });
  }
});

test("Windows honor-dev probe calls only the controller status, returning only readiness flags", { skip: process.platform !== "win32" }, async t => {
  if (spawnSync("python", ["-IBS", "-c", "pass"]).status !== 0) {
    t.skip("Windows Python is not on PATH");
    return;
  }
  const controller = join(dir, "控制器.py");
  const oldController = process.env.PI_WEB_CLOUD_CONTROLLER;
  t.after(() => {
    if (oldController === undefined) delete process.env.PI_WEB_CLOUD_CONTROLLER;
    else process.env.PI_WEB_CLOUD_CONTROLLER = oldController;
  });
  process.env.PI_WEB_CLOUD_CONTROLLER = controller;
  writeFileSync(join(dir, "pi-web", "cloud-servers.json"), JSON.stringify({
    revision: randomUUID(), servers: [{ ...row, sshHost: "honor-dev", enabled: true }],
  }));
  const probe = async (statusBody, expected, preamble = "") => {
    writeFileSync(controller, `import sys
${preamble}
SSH = ['ssh']
def status():
    assert '-oControlMaster=no' in SSH and '-oPermitLocalCommand=no' in SSH
    print('private diagnostic')
    print('private warning', file=sys.stderr)
    ${statusBody}
`);
    const response = await status.GET(request(null, {}, `status?server=${row.id}`));
    assert.equal(response.status, expected ? 200 : 503);
    if (expected) assert.deepEqual(await response.json(), expected);
    else assert.equal(await response.text(), "");
  };
  const noWorker = { online: true, worker: false, vpn: false, debian: false, docker: false };
  await probe(`return dict(ssh=dict(online=True, diagnostic='private IP'), health=dict(vpn_verified=True),
                debian=dict(online=True), docker=dict(online=True, policy_block='private policy'),
                tasks=[{'id': 'private task'}], credentials='private credential')`,
  { online: true, worker: true, vpn: true, debian: true, docker: false });
  await probe("return dict(ssh=dict(online=True), health=None)", noWorker);
  await probe("return dict(ssh=dict(online=False), tasks=['private task'])", { ...noWorker, online: false });
  await probe("raise RuntimeError('private diagnostic')", null);
  await probe("pass", { ...noWorker, online: false, controllerIssue: "unavailable" }, "raise RuntimeError('private import failure')");
});
