import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import * as delivery from "./cloud-delivery.ts";

const item = { path: "图/a.png", type: "image", size: delivery.AUTO_DOWNLOAD_BYTES,
  sha256: "f".repeat(64), origin: "auto", auto: true };
const manifest = { version: 1, id: randomUUID(), taskId: randomUUID(), runKey: randomUUID(),
  createdAt: new Date().toISOString(), source: { branch: "main", head: "1".repeat(40), dirty: false },
  items: [item], skipped: [{ path: "too.mov", reason: "too-large" }] };

test("manifest validates version, identity, metadata and skips", () => {
  assert.deepEqual(delivery.parseManifest(manifest), manifest);
  for (const patch of [{ id: "../x" }, { version: 2 }, { taskId: null }, { runKey: "bad" }, { createdAt: "not a date" },
    { title: 1 }, { source: { ...manifest.source, dirty: 0 } }, { items: null }, { skipped: [null] },
    { skipped: [{ path: "../x", reason: "excluded" }] }, { skipped: [{ path: "a", reason: "bad" }] }]) {
    assert.equal(delivery.parseManifest({ ...manifest, ...patch }), undefined);
  }
});

test("manifest enforces paths, classifications, hashes, item and byte limits", () => {
  const parse = items => delivery.parseManifest({ ...manifest, items });
  assert.ok(parse([{ ...item, size: delivery.MAX_FILE_BYTES, auto: false }]));
  assert.equal(parse([item, item]), undefined);
  assert.equal(parse(Array.from({ length: delivery.MAX_ITEMS + 1 }, (_, i) => ({ ...item, size: 1, path: i + ".png" }))), undefined);
  for (const patch of [{ path: "x/../y.png" }, { path: "X:/a.png" }, { path: "x\\y.png" }, { type: "audio" },
    { type: "bogus" }, { title: [] }, { origin: "unknown" }, { auto: false }, { sha256: "g".repeat(64) },
    { sha256: "00" }, { size: -1 }, { size: 0.5 }, { size: delivery.AUTO_DOWNLOAD_BYTES + 1 },
    { size: delivery.MAX_FILE_BYTES + 1, auto: false }]) {
    assert.equal(parse([{ ...item, ...patch }]), undefined);
  }
});

test("skip-only manifests bound skipped entries and validate the overflow count", () => {
  const skipped = Array(500).fill(manifest.skipped[0]);
  const m = { ...manifest, items: [], skipped, skippedMore: 2 };
  assert.deepEqual(delivery.parseManifest(m), m);
  for (const skippedMore of [-1, 1.5, "1", null, 2 ** 53]) {
    assert.ok(!delivery.parseManifest({ ...m, skippedMore }));
  }
  assert.ok(!delivery.parseManifest({ ...m, skipped: [...skipped, skipped[0]] }));
});
