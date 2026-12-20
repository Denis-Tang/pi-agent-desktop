import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createJiti } from "jiti";

const source = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { isCloudProjectHint, isCloudWorkspaceHint } = await jiti.import("@/lib/cloud-workspace-hint");
const { createElement: h } = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { SessionSidebar } = await jiti.import("./SessionSidebar.tsx");
const cwd = "D:/agent/pi-web/cloud/6ba7b810-9dad-41d1-80b4-00c04fd430c8/repos/owner/repo";

function renderRow(identity, status = {}) {
  const session = {
    ...identity, id: "selected", firstMessage: "Check the diff", modified: new Date().toISOString(),
    worker: { repo: "owner/repo", serverName: "Lab", ...status },
  };
  return renderToStaticMarkup(h(I18nProvider, null, h(SessionSidebar, {
    selectedSessionId: session.id, transientWorker: session, onNewRemoteSession: () => {},
  })));
}

test("Worker projects stay out of local menus and are distinct from Debian workspaces", () => {
  assert.equal(isCloudProjectHint(cwd), true);
  assert.equal(isCloudWorkspaceHint(cwd), false);
  assert.equal(isCloudProjectHint("D:/agent/cloud-workspaces/0123456789abcdef"), true);
  assert.equal(isCloudProjectHint("D:/owner/repo"), false);
  for (const identity of [{ source: "worker", cwd: "pending" }, { cwd }]) {
    const html = renderRow(identity);
    assert.match(html, /sidebar-project-tree-name">owner\/repo · Lab</);
    assert.match(html, /sidebar-project-tree-folder"[^>]*><svg[^>]*data-mark="cloud"/);
    assert.match(html, /session-item is-selected/);
    assert.doesNotMatch(html, /sidebar-project-tree-row-actions|session-item-more|session-item-menu/);
  }
  assert.match(source, /onContextMenu=\{cloudGroup \? undefined/);
});

test("Worker rows block keyboard edits, native context menus and hover actions", () => {
  for (const name of ["startRename", "beginDeleteConfirmation", "handleContextMenu"]) {
    assert.match(source.slice(source.indexOf(`const ${name} = useCallback`), source.indexOf(`const ${name} = useCallback`) + 180), /if \(workerRow\) return;/);
  }
  assert.match(source, /const showActions = hovered \|\| treeFocused \|\| touchMode \|\| menuOpen \? !workerRow : false/);
  assert.match(source, /if \(isWorkerRow\(session\)\) continue;/);
});

test("Worker rows label offline and outdated sessions while preserving running state", () => {
  assert.match(renderRow({ cwd }, { offline: true }), /worker-session-badge">Offline</);
  assert.match(renderRow({ cwd }, { workerOutdated: true }), /worker-session-badge">Worker update required</);
  assert.doesNotMatch(renderRow({ cwd }), /worker-session-badge/);
  assert.match(source, /runningSessionIds\.has\(node\.session\.id\)/);
});

test("cloud project creation requires project support and finished rows offer a continuation menu", () => {
  assert.doesNotMatch(renderRow({ cwd }, { projectsCapable: false }), /New session in owner/);
  const html = renderRow({ cwd }, { projectsCapable: true, finished: true });
  assert.match(html, /New session in owner\/repo/);
  assert.match(html, /is-finished/);
  assert.match(html, /worker-session-badge">Finished/);
  assert.match(html, /session-item-more/);
});
