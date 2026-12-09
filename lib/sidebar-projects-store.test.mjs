import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  getSidebarProjectsPath, pruneMissingEmptyProjects, readRegisteredProjectRoots, readSidebarProjectsState,
  registerSidebarProject, removeSidebarProjectEntry, writeSidebarProjectOrder,
} = await jiti.import("./sidebar-projects-store.ts");
const { projectIdentityKey } = await jiti.import("./project-identity.ts");
const early = "2026-01-01T00:00:00.000Z";
const later = "2026-02-01T00:00:00.000Z";
const empty = { version: 1, projects: [], order: [] };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-sidebar-projects-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    globalThis.__piAllowedRootsCache = undefined;
  });
  return { dir, file: getSidebarProjectsPath(dir) };
}

test("reads missing and corrupt state as empty", (t) => {
  const { file } = fixture(t);
  assert.deepEqual(readSidebarProjectsState(file), empty);
  fs.mkdirSync(path.dirname(file));
  for (const invalid of ["{", "null", '{"version":1,"projects":[{"key":"/","root":"/"}],"order":[]}', '{"version":2,"projects":[],"order":[]}']) {
    fs.writeFileSync(file, invalid);
    assert.deepEqual(readSidebarProjectsState(file), empty);
  }
});

test("the project key is idempotent, while registration can retain an earlier session date", (t) => {
  const { dir, file } = fixture(t);
  const root = path.join(dir, "repo");
  const key = projectIdentityKey(root);
  globalThis.__piAllowedRootsCache = { roots: new Set(), expiresAt: Infinity };
  assert.deepEqual(registerSidebarProject({ root, createdAt: later }, file).projects, [{ key, root, createdAt: later }]);
  assert.equal(globalThis.__piAllowedRootsCache, undefined);
  const variant = `${root}${path.sep}`;
  registerSidebarProject({ root: variant, createdAt: "2026-03-01T00:00:00.000Z" }, file);
  registerSidebarProject({ root: variant, createdAt: "2026-01-01" }, file);
  assert.deepEqual(readSidebarProjectsState(file).projects, [{ key, root: variant, createdAt: later }]);
  registerSidebarProject({ root, createdAt: "2026-01-01T08:00:00+08:00" }, file);
  assert.deepEqual(readSidebarProjectsState(file).projects, [{ key, root, createdAt: early }]);
});

test("order deduplicates keys and removal clears both the registry and its place", (t) => {
  const { dir, file } = fixture(t);
  const root = path.join(dir, "repo");
  const key = projectIdentityKey(root);
  registerSidebarProject({ root }, file);
  assert.deepEqual(writeSidebarProjectOrder(["", " ", key, key, "/session-backed"], file).order, [key, "/session-backed"]);
  assert.deepEqual(readRegisteredProjectRoots(file), [root]);
  globalThis.__piAllowedRootsCache = { roots: new Set([root]), expiresAt: Infinity };
  assert.deepEqual(removeSidebarProjectEntry(`${root}${path.sep}`, file), { ...empty, order: ["/session-backed"] });
  assert.deepEqual(readSidebarProjectsState(file).order, ["/session-backed"]);
  assert.equal(globalThis.__piAllowedRootsCache, undefined);
});

test("pruning requires an absent target and a reachable parent, and skips session-backed projects", (t) => {
  const { dir, file } = fixture(t);
  const roots = ["existing", "gone", "replaced", "protected", "busy", "session", "offline/repo"].map((name) => path.join(dir, name));
  const [existing, gone, replaced, denied, busy, session, offline] = roots;
  const keys = roots.map((root) => projectIdentityKey(root));
  for (const root of roots) registerSidebarProject({ root, createdAt: early }, file);
  writeSidebarProjectOrder(keys, file);
  const calls = [];
  const fsOps = {
    statSync(target) {
      calls.push(target);
      if (target === existing || target === dir) return { isDirectory: () => true };
      const code = new Map([[denied, "EPERM"], [busy, "EBUSY"], [replaced, "ENOTDIR"], [path.dirname(offline), "EACCES"]]).get(target) ?? "ENOENT";
      throw Object.assign(new Error(code), { code });
    },
  };
  const cache = { roots: new Set(), expiresAt: Infinity };
  globalThis.__piAllowedRootsCache = cache;
  const state = pruneMissingEmptyProjects(new Set([projectIdentityKey(session)]), file, fsOps);
  const kept = [existing, denied, busy, session, offline];
  assert.deepEqual(state.projects.map(({ root }) => root), kept);
  assert.deepEqual(state.order, kept.map((root) => projectIdentityKey(root)));
  assert.ok(calls.includes(gone) && calls.includes(dir) && calls.includes(path.dirname(offline)));
  assert.ok(!calls.includes(session));
  assert.equal(globalThis.__piAllowedRootsCache, undefined);
  globalThis.__piAllowedRootsCache = cache;
  assert.deepEqual(pruneMissingEmptyProjects(new Set([projectIdentityKey(session)]), file, fsOps), state);
  assert.equal(globalThis.__piAllowedRootsCache, cache);
});
