import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { groupByProject } = await jiti.import("./project-group.ts");
const { projectIdentityKey } = await jiti.import("./project-identity.ts");
const { buildRecentProjectRoots, computeReorderedProjectOrder, mergeAndOrderProjects, normalizeProjectKey } = await jiti.import("./project-order.ts");

const date = (day) => `2026-01-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const session = (root, created, modified = created) => ({
  id: `${root}-${created}`, cwd: root, projectRoot: root, created: date(created), modified: date(modified),
});
const registered = (root, createdAt) => ({ key: normalizeProjectKey(root), root, createdAt });
const roots = (groups) => groups.map((group) => group.projectRoot);

function merge(sessions, overrides = {}) {
  const groups = groupByProject(sessions);
  return mergeAndOrderProjects({
    filteredGroups: groups, unfilteredGroups: groups, registeredProjects: [],
    archivedProjectRoots: new Set(), pinnedProjects: new Set(), customOrder: [], isFiltering: false,
    ...overrides,
  });
}

test("project keys share Windows and POSIX server identity rules", () => {
  for (const root of ["C:/", "D:/Code/../Repo//", "D:\\Repo\\", "\\\\SERVER\\Share", "//server/share/dir/..", "\\\\server\\share\\Dir\\"]) {
    assert.equal(normalizeProjectKey(root), projectIdentityKey(root, "win32"), root);
  }
  for (const root of ["/", "///", "/Code/./Sub/../", "/Code\\File//"]) {
    assert.equal(normalizeProjectKey(root), projectIdentityKey(root, "linux"), root);
  }
});

test("registered empty projects appear in fixed order and in the recent picker", () => {
  const { activeProjects, unfilteredSessionCountByKey } = merge([session("D:\\Live", 1)], {
    registeredProjects: [registered("D:/New", date(3)), registered("D:/LIVE/", date(2)), registered("D:/Hidden", date(4))],
    archivedProjectRoots: new Set(["d:\\HIDDEN"]),
  });
  assert.deepEqual(roots(activeProjects), ["D:/New", "D:\\Live"]);
  assert.deepEqual(activeProjects[0].sessions, []);
  assert.equal(unfilteredSessionCountByKey.get("d:\\new"), 0);
  assert.deepEqual(buildRecentProjectRoots(activeProjects, ["d:\\new\\", "d:/live", "D:/Legacy"]), ["D:/New", "D:\\Live", "D:/Legacy"]);
});

test("search and archive preserve unfiltered counts and earliest dates across path variants", () => {
  const first = session("D:/Repo/", 2);
  const match = session("d:\\repo", 5);
  const sessions = [first, match, session("/unmatched", 1)];
  const options = {
    registeredProjects: [registered("/empty", date(6))],
    archivedProjectRoots: new Set(["D:\\Repo"]),
  };
  const result = merge(sessions, { ...options, isFiltering: true, filteredGroups: groupByProject([match]) });
  assert.deepEqual(roots(result.activeProjects), []);
  assert.deepEqual(roots(result.archivedProjects), [match.projectRoot]);
  assert.equal(result.archivedProjects[0].sessions.length, 1);
  assert.equal(result.unfilteredSessionCountByKey.get("d:\\repo"), 2);
  assert.equal(result.earliestCreatedByKey.get("d:\\repo"), date(2));
  assert.equal(result.unfilteredSessionCountByKey.get("/unmatched"), 1);
  assert.equal(merge(sessions, options).archivedProjects[0].sessions.length, 2);
});

test("creation time orders each band and new projects precede saved positions", () => {
  const sessions = [session("/b", 2, 12), session("/a", 2, 10), session("/old", 1, 15), session("D:/Pin", 1)];
  const settings = { pinnedProjects: new Set(["d:\\pin\\"]) };
  assert.deepEqual(roots(merge(sessions, settings).activeProjects), ["D:/Pin", "/a", "/b", "/old"]);
  sessions[2].modified = date(27);
  assert.deepEqual(roots(merge(sessions, settings).activeProjects), ["D:/Pin", "/a", "/b", "/old"]);
  assert.deepEqual(roots(merge(sessions, {
    ...settings, customOrder: ["/old", "/b", "/a"], registeredProjects: [registered("/new", date(6))],
  }).activeProjects), ["D:/Pin", "/new", "/old", "/b", "/a"]);
});

test("pinned and unpinned moves preserve unrelated and archived positions", () => {
  const customOrder = ["/pin1", "/a", "/archived", "/pin2", "/b"];
  const pins = computeReorderedProjectOrder({
    bandKeys: ["/pin1", "/pin2"], customOrder, draggedKey: "/pin2", targetKey: "/pin1", position: "before",
  });
  assert.deepEqual(pins, ["/pin2", "/a", "/archived", "/pin1", "/b"]);
  const unpinned = { bandKeys: ["/new", "/a", "/b"], customOrder: pins, draggedKey: "/new", targetKey: "/b", position: "after" };
  assert.deepEqual(computeReorderedProjectOrder(unpinned), [...pins, "/new"]);
  assert.deepEqual(computeReorderedProjectOrder({ ...unpinned, targetKey: "/pin1" }), pins);
  assert.deepEqual(computeReorderedProjectOrder({ ...unpinned, targetKey: "/a", position: "before" }), pins);
  assert.deepEqual(computeReorderedProjectOrder({ ...unpinned, targetKey: "/new" }), pins);
});

test("retaining a session-backed project preserves its age after all sessions are deleted", () => {
  const retained = merge([session("/older", 1, 19), session("/newer", 2)], {
    registeredProjects: [registered("/older", date(10))],
  });
  const createdAt = retained.earliestCreatedByKey.get("/older");
  assert.equal(createdAt, date(1));
  const after = merge([session("/newer", 2)], { registeredProjects: [registered("/older", createdAt)] });
  assert.deepEqual(roots(after.activeProjects), ["/newer", "/older"]);
  assert.deepEqual(after.activeProjects[1].sessions, []);
});
