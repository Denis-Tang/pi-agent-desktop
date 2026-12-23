import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { GET, PUT } = await jiti.import("./route.ts");
const { cloudRoot } = await jiti.import("../../../../lib/cloud-delivery.ts");

test("artifacts/file rejects Worker session ids and Worker cloud paths", async () => {
  const workerId = "worker.11111111-1111-4111-8111-111111111111.22222222-2222-4222-8222-222222222222";
  const getBySession = await GET(new Request(
    `http://127.0.0.1:30141/api/artifacts/file?session=${encodeURIComponent(workerId)}&toolCallId=tc1`,
    { headers: { host: "127.0.0.1:30141" } },
  ));
  assert.equal(getBySession.status, 404);

  const cloudFile = path.join(cloudRoot(), "server", "sessions", "task", "session.jsonl");
  const getByPath = await GET(new Request(
    `http://127.0.0.1:30141/api/artifacts/file?path=${encodeURIComponent(cloudFile)}`,
    { headers: { host: "127.0.0.1:30141" } },
  ));
  assert.equal(getByPath.status, 404);

  const putCloud = await PUT(new Request("http://127.0.0.1:30141/api/artifacts/file", {
    method: "PUT",
    headers: { host: "127.0.0.1:30141", "content-type": "application/json" },
    body: JSON.stringify({ path: cloudFile, role: "output" }),
  }));
  assert.equal(putCloud.status, 404);
});
