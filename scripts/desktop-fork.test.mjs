import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const read = path => readFileSync(new URL(`../${path}`, import.meta.url));
const jiti = createJiti(import.meta.url);

test("desktop updater, Settings and release links stay on the fork", async () => {
  const { APP_UPDATE_PROJECTS, checkAppUpdate } = await jiti.import("../lib/app-updates.ts");
  const { APP_REPOSITORY_URL, APP_RELEASES_URL } = await jiti.import("../lib/branding.ts");
  const repo = "Denis-Tang/pi-agent-desktop";
  const releases = `https://github.com/${repo}/releases`;
  const config = JSON.parse(read("src-tauri/tauri.conf.json"));
  assert.deepEqual(config.plugins.updater.endpoints, [`${releases}/latest/download/latest.json`]);
  assert.equal(APP_REPOSITORY_URL, `https://github.com/${repo}`);
  assert.equal(APP_RELEASES_URL, releases);
  const desktop = APP_UPDATE_PROJECTS.find(p => p.id === "pi-agent-desktop");
  assert.equal(desktop.repository, repo);
  const update = await checkAppUpdate({ ...desktop, currentVersion: "0.9.1" }, {
    fetcher: async url => {
      assert.equal(url, `https://api.github.com/repos/${repo}/releases/latest`);
      return Response.json({ tag_name: "desktop-v0.9.2", html_url: `${releases}/tag/desktop-v0.9.2` });
    },
  });
  assert.equal(update.latestVersion, "0.9.2");
});

test("upstream release jobs cannot publish over our desktop-v channel", () => {
  for (const workflow of ["release", "release-add-intel-mac"]) {
    const source = read(`.github/workflows/${workflow}.yml`).toString();
    assert.match(source, /jobs:\s+build:\s+(?:#[^\n]*\s+)?if: github\.repository == 'abcwyc\/pi-agent-desktop'/);
  }
});

test("the nine desktop and web icons match the fork artwork", () => {
  const hash = createHash("sha256");
  for (const path of [
    "app/favicon.ico", "public/icons/apple-touch-icon.png", "public/icons/icon-192.png", "public/icons/icon-512.png",
    "src-tauri/icons/32x32.png", "src-tauri/icons/128x128.png", "src-tauri/icons/128x128@2x.png",
    "src-tauri/icons/icon.ico", "src-tauri/icons/icon.icns",
  ]) hash.update(read(path));
  assert.equal(hash.digest("hex"), "26e8c8e6bb70fb7fbf966e2f92fbd8dab5b134b74ef0e7492e1d990dd4f43a27");
});

test("Windows release keeps the local build, trace cleanup and signature checks", () => {
  assert.equal(JSON.parse(read("package.json")).scripts["desktop:release"], "node scripts/desktop-release-windows.mjs");
  const release = read("scripts/desktop-release-windows.mjs").toString();
  for (const marker of ["windows-trace-shim.cjs", "--max-old-space-size", "await scrubStagedPayload()", ".nft.json", "--remap-path-prefix", "verifyUpdaterSignature({"]) {
    assert.ok(release.includes(marker), `missing release step: ${marker}`);
  }
});
