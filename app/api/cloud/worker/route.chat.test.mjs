import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
