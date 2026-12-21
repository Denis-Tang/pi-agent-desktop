import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const serverId = randomUUID(), taskId = randomUUID(), deliveryId = randomUUID();
// <img>/<audio>/<video> cannot add x-pi-cloud, so this route is reached the way
// /api/files is: same-origin media loads without the custom header.
const headers = { host: "localhost", "sec-fetch-site": "same-origin" };
let root;
before(async () => {
  root = mkdtempSync(join(tmpdir(), "pi-delivery-route-"));
  process.env.PI_CODING_AGENT_DIR = root;
  const { saveServers } = await jiti.import("@/lib/cloud-servers.ts");
  await saveServers([{ id: serverId, name: "Fake", sshHost: "fake", enabled: true }], "0");
});
after(() => rmSync(root, { recursive: true, force: true }));

const { GET } = await jiti.import("./route.ts");
const get = (path, extra, patch) => GET(new Request("http://localhost/api/cloud/deliveries/file?" +
  new URLSearchParams({ serverId, taskId, deliveryId, path, ...patch }), { headers: { ...headers, ...extra } }));
const types = { png: "image/png", svg: "image/svg+xml", opus: "audio/ogg", mov: "video/quicktime",
  pdf: "application/pdf", glb: "model/gltf-binary", gltf: "model/gltf+json",
  html: null, docx: null, bmp: null, bin: null };
before(async () => {
  const { syncDeliveries } = await jiti.import("@/lib/cloud-delivery-sync.ts");
  const { deliveryType, AUTO_DOWNLOAD_BYTES } = await jiti.import("@/lib/cloud-delivery.ts");
  const sha256 = createHash("sha256").update("012345").digest("hex");
  const items = Object.keys(types).map(ext => ({ path: "a." + ext, type: deliveryType("a." + ext),
    size: 6, auto: true, origin: "declared", sha256 }));
  items.push({ ...items[0], path: "later.png", auto: false, size: AUTO_DOWNLOAD_BYTES + 1 });
  const manifest = { id: deliveryId, taskId, version: 1, runKey: randomUUID(), createdAt: new Date().toISOString(),
    source: { branch: "main", head: "0".repeat(40), dirty: false }, items, skipped: [] };
  await syncDeliveries(serverId, taskId, {
    workerSSH: async () => ({ deliveries: [manifest] }),
    workerReadStream: async (_, req, sink) => { sink.end("012345"); },
  });
});

test("cross-site, foreign-origin, remote, traversal, invalid ids, missing and manual files are denied", async () => {
  assert.equal((await get("a.png", { "sec-fetch-site": "same-origin" })).status, 200, "media element load without x-pi-cloud");
  for (const extra of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" },
    { "x-forwarded-for": "10.0.0.1" }]) {
    assert.equal((await get("a.png", extra)).status, 403, JSON.stringify(extra));
  }
  for (const path of ["../a.png", "a\\b", "C:/x", "/a", ""]) assert.equal((await get(path)).status, 400);
  for (const key of ["serverId", "taskId", "deliveryId"]) assert.equal((await get("a.png", {}, { [key]: "bad" })).status, 400);
  assert.equal((await get("a.png", {}, { serverId: randomUUID() })).status, 404);
  for (const path of ["missing", "later.png"]) assert.equal((await get(path)).status, 404);
});

test("Range accepts closed, suffix and open forms, clamps end and rejects invalid/multipart", async () => {
  for (const [range, content, span] of [["1-3", "123", "1-3"], ["-2", "45", "4-5"], ["3-", "345", "3-5"], ["4-99", "45", "4-5"]]) {
    const res = await get("a.mov", { range: "bytes=" + range });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-length"), String(content.length));
    assert.equal(res.headers.get("content-range"), "bytes " + span + "/6");
    assert.equal(await res.text(), content);
  }
  for (const range of ["bytes=6-", "bytes=2-1", "bytes=-0", "bytes=1-2,3-4", "other"]) {
    const res = await get("a.mov", { range });
    assert.equal(res.status, 416);
    assert.equal(res.headers.get("content-range"), "bytes */6");
  }
});

test("only delivery extensions preview, SVG sandboxed, everything else attachment", async () => {
  for (const [ext, type] of Object.entries(types)) {
    const res = await get("a." + ext);
    assert.equal(res.status, 200, ext);
    assert.equal(res.headers.get("content-type"), type ?? "application/octet-stream");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    if (!type) assert.match(res.headers.get("content-disposition"), /^attachment/);
    if (ext === "svg") assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    assert.equal(await res.text(), "012345");
  }
});
