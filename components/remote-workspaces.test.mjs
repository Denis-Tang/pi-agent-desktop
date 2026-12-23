import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  let throwOnSet = false;
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) {
      if (throwOnSet) throw new Error("QuotaExceededError");
      map.set(key, String(value));
    },
    removeItem(key) { map.delete(key); },
    setThrowOnSet(flag) { throwOnSet = flag; },
    dump() { return Object.fromEntries(map); },
  };
}

function createFakeWindow(storage = createMemoryStorage()) {
  const target = new EventTarget();
  return {
    localStorage: storage,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };
}

async function loadFreshModule() {
  const jiti = createJiti(import.meta.url, { moduleCache: false, tsconfigPaths: true });
  return await jiti.import("./remote-workspaces.ts");
}

test("repo validators classify scratch, workspace, and GitHub repos cleanly", async () => {
  const mod = await loadFreshModule();
  const uuid = "12345678-1234-4234-8234-123456789abc";

  assert.equal(mod.isScratchRepo(`pi-scratch/${uuid}`), true);
  assert.equal(mod.isScratchRepo(`PI-SCRATCH/${uuid.toUpperCase()}`), true);
  assert.equal(mod.isScratchRepo(`pi-workspace/${uuid}`), false);

  assert.equal(mod.isWorkspaceRepo(`pi-workspace/${uuid}`), true);
  assert.equal(mod.isWorkspaceRepo("pi-workspace/not-a-uuid"), false);

  assert.equal(mod.isGithubWorkspaceRepo("Denis-Tang/pi-agent-desktop"), true);
  assert.equal(mod.isGithubWorkspaceRepo("owner/repo.git"), false);
  assert.equal(mod.isGithubWorkspaceRepo(`pi-scratch/${uuid}`), false);
  assert.equal(mod.isGithubWorkspaceRepo(`pi-workspace/${uuid}`), false);
  assert.equal(mod.isGithubWorkspaceRepo("owner/.."), false);
  assert.equal(mod.isGithubWorkspaceRepo("bad/repo/extra"), false);
});

test("remoteWorkspaceKey normalizes repo case and URL-encodes serverId", async () => {
  const mod = await loadFreshModule();
  assert.equal(
    mod.remoteWorkspaceKey({ serverId: "srv.1", repo: "Owner/Repo" }),
    mod.remoteWorkspaceKey({ serverId: "srv.1", repo: "owner/repo" }),
  );
  assert.equal(
    mod.remoteWorkspaceKey({ serverId: "srv/a", repo: "Owner/Repo" }),
    "remote-workspace:srv%2Fa/owner/repo",
  );
});

test("saveRemoteWorkspace persists valid entries, deduplicates case-insensitively, and tolerates storage errors", async (t) => {
  const originalWindow = globalThis.window;
  const originalCustomEvent = globalThis.CustomEvent;
  const storage = createMemoryStorage();
  globalThis.window = createFakeWindow(storage);
  t.after(() => {
    globalThis.window = originalWindow;
    globalThis.CustomEvent = originalCustomEvent;
  });

  const mod = await loadFreshModule();
  const uuid = "12345678-1234-4234-8234-123456789abc";

  // Invalid entries are ignored.
  mod.saveRemoteWorkspace({ serverId: "bad id", name: "App", repo: "owner/repo" });
  mod.saveRemoteWorkspace({ serverId: "srv-1", name: "   ", repo: "owner/repo" });
  mod.saveRemoteWorkspace({ serverId: "srv-1", name: "App", repo: `pi-scratch/${uuid}` });
  assert.deepEqual(storage.dump(), {});

  // Valid GitHub & folder workspace entries are saved and trimmed.
  mod.saveRemoteWorkspace({ serverId: "srv-1", name: "  My Repo  ", repo: "Owner/Repo" });
  mod.saveRemoteWorkspace({ serverId: "srv-1", name: "Duplicate Case", repo: "owner/repo" });
  mod.saveRemoteWorkspace({ serverId: "srv-1", name: "Empty Project", repo: `pi-workspace/${uuid}` });

  const saved = JSON.parse(storage.getItem("pi-web:remote-workspaces-v1"));
  assert.deepEqual(saved, [
    { serverId: "srv-1", name: "Empty Project", repo: `pi-workspace/${uuid}` },
    { serverId: "srv-1", name: "My Repo", repo: "Owner/Repo" },
  ]);

  // Storage failure degrades gracefully in memory without throwing.
  storage.setThrowOnSet(true);
  assert.doesNotThrow(() => {
    mod.saveRemoteWorkspace({ serverId: "srv-2", name: "Memory Only", repo: "org/app" });
  });
});

test("requestRemoteWorkspace dispatches serverId events and unsubscribes cleanly", async (t) => {
  const originalWindow = globalThis.window;
  globalThis.window = createFakeWindow();
  t.after(() => { globalThis.window = originalWindow; });

  const mod = await loadFreshModule();
  const received = [];
  const off = mod.onRemoteWorkspaceRequest((serverId) => received.push(serverId));

  mod.requestRemoteWorkspace("srv-1");
  globalThis.window.dispatchEvent(new CustomEvent("pi:request-remote-workspace", { detail: 42 }));
  off();
  mod.requestRemoteWorkspace("srv-2");

  assert.deepEqual(received, ["srv-1"]);
});
