import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { jsonResponse } = await jiti.import("./json-response.ts");

test("large JSON bodies stay readable and vary on the HTTP transport encoding", async () => {
  const data = { value: "large payload ".repeat(200) };
  const response = jsonResponse(data, { headers: { Vary: "Origin" } });
  assert.equal(response.headers.get("Content-Encoding"), null);
  assert.equal(response.headers.get("Vary"), "Origin, Accept-Encoding");
  assert.deepEqual(await response.json(), data);
});

test("keeps the caller's status and an existing encoding variation", () => {
  const response = jsonResponse({ value: "large payload ".repeat(200) }, {
    status: 202, headers: { Vary: "accept-encoding" },
  });
  assert.equal(response.status, 202);
  assert.equal(response.headers.get("Vary"), "accept-encoding");
});

test("small JSON responses do not add a variation", async () => {
  const response = jsonResponse({ ok: true });
  assert.equal(response.headers.get("Vary"), null);
  assert.deepEqual(await response.json(), { ok: true });
});
