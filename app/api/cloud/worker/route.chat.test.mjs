import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { createJiti } from "jiti";

const root = mkdtempSync(join(tmpdir(), "pi-chat-route-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = root;
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { POST } = await jiti.import("./route.ts");
const post = (action, fields = {}, headers = {}) => POST(new Request("http://localhost/api/cloud/worker", {
  method: "POST", headers: { host: "localhost", "x-pi-cloud": "status", "content-type": "application/json", ...headers },
  body: JSON.stringify({ action, serverId: randomUUID(), id: randomUUID(), ...fields }),
}));

test("internal streams never reach the JSON proxy", async () => {
  for (const action of ["history", "follow"]) {
    assert.equal((await post(action, { offset: 0 })).status, 400);
    assert.equal((await post(action, {}, { "x-forwarded-for": "10.0.0.1" })).status, 403);
  }
});

test("only image start/send get the expanded limit and image validation", async () => {
  const image = { mimeType: "image/png", data: Buffer.alloc(10 * 1024 ** 2).toString("base64") };
  for (const action of ["start", "send"]) {
    assert.equal((await post(action, { images: [image, image] })).status, 404);
    assert.equal((await post(action, { images: [{ mimeType: "image/png", data: "!" }] })).status, 400);
    assert.equal((await post(action, { images: [], prompt: "a".repeat(524288) })).status, 413);
    assert.equal((await post(action, {}, { "content-length": "31000000" })).status, 413);
  }
  assert.equal((await post("list", { images: [image] })).status, 413);
});

test("running sends require a compatible Worker; old Workers still receive ordinary sends", async t => {
  const { saveServers } = await jiti.import("../../../../lib/cloud-servers.ts");
  const serverId = randomUUID(), id = randomUUID(), runKey = randomUUID(), requestId = randomUUID();
  await saveServers([{ id: serverId, name: "fixture", sshHost: "test-device", enabled: true }], "0");
  const calls = [];
  let version = "0.6.0", failProbe = false;
  const mock = t.mock.method(childProcess, "execFile", (_command, _args, _options, callback) => {
    const stdin = new PassThrough();
    stdin.on("finish", () => {
      const req = JSON.parse(stdin.read().toString());
      calls.push(req);
      // An old Worker would ignore streamingBehavior and could start a run if idle.
      if (req.action === "probe" && failProbe) return callback(Object.assign(Error("private SSH detail"), { code: 1 }), "", "");
      callback(null, JSON.stringify(req.action === "probe" ? { version } : { id, runKey }), "");
    });
    return { stdin };
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const send = fields => post("send", { serverId, id, requestId, prompt: "next", ...fields });
  for (const streamingBehavior of [null, "queue", "follow_up"]) assert.equal((await send({ streamingBehavior })).status, 400);
  assert.equal((await post("start", { serverId, id, streamingBehavior: "steer" })).status, 400);
  assert.equal((await send({ expectedRunKey: runKey })).status, 400);
  assert.equal((await send({ streamingBehavior: "steer", expectedRunKey: "not a run key" })).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await send({})).status, 200);
  assert.deepEqual(calls.splice(0).map(req => req.action), ["send"]);
  for (version of ["0.6.0", "0.7.0-rc.1", undefined]) {
    const res = await send({ streamingBehavior: "steer" });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "worker_outdated");
    assert.deepEqual(calls.splice(0), [{ action: "probe", serverId, versionOnly: true }]);
  }
  failProbe = true;
  const failed = await send({ streamingBehavior: "steer", expectedRunKey: runKey });
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: "Could not verify Worker version", accepted: false });
  assert.deepEqual(calls.splice(0), [{ action: "probe", serverId, versionOnly: true }]);
  failProbe = false;
  version = "0.7.0";
  const res = await send({ streamingBehavior: "followUp", expectedRunKey: runKey });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).runKey, runKey);
  assert.deepEqual(calls.map(req => req.action), ["probe", "send"]);
  assert.equal(calls[1].streamingBehavior, "followUp");
  assert.equal(calls[1].expectedRunKey, runKey);
  assert.equal(calls[1].requestId, requestId);
});
