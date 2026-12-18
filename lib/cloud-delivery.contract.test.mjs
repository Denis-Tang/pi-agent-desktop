// The Worker is deployed separately from the desktop, so the delivery rules
// exist twice: worker/deliver.mjs (source of truth) and lib/cloud-delivery.ts.
// This test keeps them equal.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as worker from "../worker/deliver.mjs";
import * as desktop from "./cloud-delivery.ts";

test("desktop delivery constants mirror the worker", () => {
  for (const key of ["DELIVERY_MANIFEST_VERSION", "MAX_FILE_BYTES", "AUTO_DOWNLOAD_BYTES", "MAX_ITEMS", "MAX_LISTED_DELIVERIES"]) {
    assert.equal(desktop[key], worker[key], key);
  }
  assert.deepEqual(
    Object.fromEntries(Object.entries(desktop.DELIVERY_TYPES).map(([k, v]) => [k, [...v]])),
    Object.fromEntries(Object.entries(worker.DELIVERY_TYPES).map(([k, v]) => [k, [...v]])),
  );
});

test("both sides classify and validate paths the same way", () => {
  const paths = ["a/b.PNG", "x.glb", "y.gltf", "song.opus", "doc.pdf", "notes.txt", "noext",
    "../a.png", "/abs.png", "C:/x.png", "a\\b.png", "a//b.png", "./a.png", "a/./b.png", "ok/dir/file.webm", "bad\u0001.png", ""];
  for (const path of paths) {
    assert.equal(desktop.relativeDeliveryPath(path), worker.relativeDeliveryPath(path), `path ${JSON.stringify(path)}`);
    if (worker.relativeDeliveryPath(path)) assert.equal(desktop.deliveryType(path), worker.deliveryType(path), `type ${path}`);
  }
});
