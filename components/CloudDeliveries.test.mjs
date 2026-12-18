import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const src = "/api/cloud/deliveries/file?serverId=s&taskId=t&deliveryId=d&path=models%2Fv1%2Fscene.gltf";

test("glTF references resolve relative to the model inside the same delivery", async () => {
  const { modelResourceUrl } = await jiti.import("./ModelPreview.tsx");
  const url = new URL(modelResourceUrl(src, "../maps/./石%20%23%26.png"), "http://localhost");
  assert.equal(url.pathname, "/api/cloud/deliveries/file");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    serverId: "s", taskId: "t", deliveryId: "d", path: "models/maps/石 #&.png",
  });
  const embedded = "data:application/octet-stream;base64,AAAA";
  assert.equal(modelResourceUrl(src, embedded), embedded);
});

test("model dependencies cannot leave the delivery or trigger network requests", async () => {
  const { modelResourceUrl } = await jiti.import("./ModelPreview.tsx");
  for (const uri of ["../../../secret", "../../%2e%2E%2fx", "/x", "//example.org/x", "https://example.org/x",
    "file:///x", "C:/x", "../../C:/x", "../..", "a%5Cb", "x%00y", "a/%ZZ", "x".repeat(1025)]) {
    assert.throws(() => modelResourceUrl(src, uri), Error, uri);
  }
});

test("polling follows synchronization or active transfers only", async () => {
  const { needsDeliveryPoll } = await jiti.import("./CloudDeliveries.tsx");
  for (const state of ["remote", "manual", "saved", "failed", "downloading"]) {
    const deliveries = [{ items: { a: { state: "saved" } } }, { items: { b: { state } } }];
    assert.equal(needsDeliveryPoll({ syncing: false, deliveries }), state === "downloading");
  }
  assert.equal(needsDeliveryPoll({ syncing: true, deliveries: [] }), true);
  assert.equal(needsDeliveryPoll({ syncing: false, deliveries: [] }), false);
});

test("all delivery translations exist with matching placeholders", async () => {
  const { getLocalePlugin, getSupportedLocales } = await jiti.import("../lib/i18n/registry.ts");
  function keys(locale) {
    const messages = getLocalePlugin(locale).messages;
    return Object.fromEntries(Object.entries(messages).filter(([key]) => key.startsWith("cloudDelivery."))
      .map(([key, value]) => [key, value.match(/\{\w+\}/g)?.sort() ?? []]));
  }
  const english = keys("en");
  assert.ok(english["cloudDelivery.saved"]);
  for (const locale of getSupportedLocales()) assert.deepEqual(keys(locale), english, locale);
});
