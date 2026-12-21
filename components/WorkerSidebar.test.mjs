import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { isLocalSession, isRemoteProjectRoot } = await jiti.import("./local-session-catalog.ts");
const sidebar = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const search = await readFile(new URL("./SessionSearch.tsx", import.meta.url), "utf8");
const local = { id: "local", cwd: "D:/owner/repo" };
const root = "D:/agent/pi-web/cloud/6ba7b810-9dad-41d1-80b4-00c04fd430c8/repos/owner/repo";
const legacy = "D:/agent/cloud-workspaces/0123456789abcdef";
const workerId = "worker.6ba7b810-9dad-41d1-80b4-00c04fd430c8.00000000-0000-4000-8000-000000000001";

test("Stable filters Worker, USB and legacy Debian sessions without altering the source catalogue", () => {
  const hidden = [
    { ...local, id: workerId },
    { ...local, id: "worker-source", source: "worker" },
    { ...local, id: "worker-metadata", worker: { repo: "owner/repo" } },
    { ...local, id: "worker-path", cwd: root },
    { ...local, id: "cloud-root", projectRoot: root },
    { ...local, id: "legacy-cloud", cwd: legacy },
    { ...local, id: "usb-project", projectRoot: "remote-workspace:usb/owner/repo" },
  ];
  const chat = { ...local, id: "local-chat", workspaceKind: "chat" };
  const catalogue = Object.freeze([local, ...hidden, chat]);
  assert.deepEqual(catalogue.filter(isLocalSession), [local, chat]);
  assert.deepEqual(catalogue, [local, ...hidden, chat]);
});

test("Stable filters saved cloud groups, and never loads a remote server or workspace picker", () => {
  assert.equal(isRemoteProjectRoot(root), true);
  assert.equal(isRemoteProjectRoot(legacy), true);
  assert.equal(isRemoteProjectRoot("remote-workspace:usb/owner/repo"), true);
  assert.equal(isRemoteProjectRoot(local.cwd), false);
  assert.match(sidebar, /setAllSessions\(data\.sessions\.filter\(isLocalSession\)\)/);
  assert.match(sidebar, /Object\.entries\(sessionUi\.state\.projects\)\.filter\(\(\[, \{ root \}\]\) => !isRemoteProjectRoot\(root\)/);
  assert.match(search, /data\.results\.filter\(\(\{ session \}\) => isLocalSession\(session\)\)/);
  assert.doesNotMatch(sidebar, /useCloudServerCatalog|useRemoteWorkspaces|RemoteWorkspaceDialog|onNewRemoteSession/);
});
