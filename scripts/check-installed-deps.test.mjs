import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { findInstallMismatches } from "./check-installed-deps.mjs";

const lock = {
  packages: {
    "node_modules/sdk": { version: "1.3.0" },
    "node_modules/tool": { version: "2.0.0", dev: true },
    "node_modules/native-mac": { version: "1.0.0", optional: true },
  },
};
const pkg = {
  dependencies: { sdk: "^1.3.0" },
  devDependencies: { tool: "^2.0.0" },
  optionalDependencies: { "native-mac": "1.0.0", "not-in-lock": "1.0.0" },
};

test("a matching install reports nothing", () => {
  const installed = { sdk: "1.3.0", tool: "2.0.0", "native-mac": "1.0.0" };
  assert.deepEqual(findInstallMismatches({ pkg, lock, readInstalledVersion: (n) => installed[n] ?? null }), []);
});

test("a stale or missing dependency is reported with both versions", () => {
  const installed = { sdk: "1.1.0" };
  assert.deepEqual(findInstallMismatches({ pkg, lock, readInstalledVersion: (n) => installed[n] ?? null }), [
    { name: "sdk", expected: "1.3.0", installed: "1.1.0" },
    { name: "tool", expected: "2.0.0", installed: null },
  ]);
});

test("a missing optional dependency is not a mismatch, a wrong version still is", () => {
  const installed = { sdk: "1.3.0", tool: "2.0.0", "native-mac": "0.9.0" };
  assert.deepEqual(findInstallMismatches({ pkg, lock, readInstalledVersion: (n) => installed[n] ?? null }), [
    { name: "native-mac", expected: "1.0.0", installed: "0.9.0" },
  ]);
});

test("this checkout's node_modules matches its lockfile", () => {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  execFileSync(process.execPath, ["scripts/check-installed-deps.mjs"], { cwd: rootDir, stdio: "pipe" });
});

test("committed lockfiles resolve every package from registry.npmjs.org", () => {
  // npm 12+ rejects tarballs from a registry host different from the configured
  // registry (EALLOWREMOTE), so mirror URLs committed from a local machine break `npm ci`.
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const offenders = [];
  for (const file of ["package-lock.json", "worker/package-lock.json", "relay/package-lock.json"]) {
    const parsed = JSON.parse(readFileSync(join(rootDir, file), "utf8"));
    for (const [pkgPath, entry] of Object.entries(parsed.packages ?? {})) {
      if (typeof entry.resolved === "string" && !entry.resolved.startsWith("https://registry.npmjs.org/")) {
        offenders.push(`${file}:${pkgPath} -> ${entry.resolved}`);
      }
    }
  }
  assert.deepEqual(offenders, [], "replace third-party registry mirror URLs with https://registry.npmjs.org/");
});
