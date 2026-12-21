import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const script = fileURLToPath(new URL("./lan-server.mjs", import.meta.url));

for (const mode of ["dev", "start"]) {
  test(`${mode}:lan refuses to start a listener even with old LAN settings`, () => {
    assert.equal(pkg.scripts[`${mode}:lan`], `node scripts/lan-server.mjs ${mode}`);
    const env = { ...process.env, PI_WEB_PASSWORD: "test-password", PI_WEB_ALLOW_UNAUTHENTICATED: "1" };
    const result = spawnSync(process.execPath, [script, mode], { env, encoding: "utf8", timeout: 5_000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /LAN access is disabled/);
  });
}
