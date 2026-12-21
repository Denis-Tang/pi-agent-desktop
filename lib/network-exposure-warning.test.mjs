import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";

const require = createRequire(import.meta.url);
const { checkNetworkExposure, getNetworkExposureWarning } = require("../bin/network-exposure-warning.js");
const scriptPath = fileURLToPath(new URL("../bin/network-exposure-warning.js", import.meta.url));

const legacyLanEnv = { ...process.env, PI_WEB_PASSWORD: "test-password", PI_WEB_ALLOW_UNAUTHENTICATED: "1" };

test("stays silent on loopback hostnames", () => {
  for (const hostname of ["127.0.0.1", "localhost", "::1", "[::1]"]) {
    assert.equal(getNetworkExposureWarning(hostname), null);
  }
});

test("refuses all non-loopback listeners", () => {
  for (const hostname of ["0.0.0.0", "::", "192.168.1.42", "desktop.example.test"]) {
    const exposure = checkNetworkExposure(hostname);
    assert.equal(exposure.fatal, true);
    assert.match(exposure.message, /LAN access is disabled/);
  }
});

test("the CLI form refuses LAN even with the old overrides, and stays silent on loopback", () => {
  const lan = spawnSync(process.execPath, [scriptPath, "0.0.0.0"], { env: legacyLanEnv, encoding: "utf8" });
  assert.equal(lan.status, 1);
  assert.match(lan.stderr, /LAN access is disabled/);
  const local = spawnSync(process.execPath, [scriptPath, "127.0.0.1"], { env: legacyLanEnv, encoding: "utf8" });
  assert.equal(local.status, 0);
  assert.equal(local.stderr, "");
});

test("pi-web refuses both the old hostname environment setting and a LAN flag before starting Next", () => {
  const cliPath = fileURLToPath(new URL("../bin/pi-web.js", import.meta.url));
  for (const args of [[], ["-H", "192.168.1.42"]]) {
    const result = spawnSync(process.execPath, [cliPath, "--no-open", ...args], {
      env: { ...legacyLanEnv, PI_WEB_HOSTNAME: "0.0.0.0" },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /LAN access is disabled/);
  }
});
