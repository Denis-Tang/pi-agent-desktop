import { projectBasename, type ProjectGroup } from "./project-group";
import type { RegisteredProject } from "./sidebar-projects-store";

/** Canonical path identity without importing a server path module. */
export function normalizeProjectKey(projectRoot: string): string {
  if (!projectRoot) return projectRoot;
  const unc = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/.exec(projectRoot);
  const drive = /^[a-zA-Z]:[\\/]/.exec(projectRoot)?.[0];
  const windows = Boolean(unc || drive);
  const separator = windows ? "\\" : "/";
  const root = unc ? `\\\\${unc[1]}\\${unc[2]}\\` : drive ? `${drive.slice(0, 2)}\\` : projectRoot.startsWith("/") ? "/" : "";
  const parts: string[] = [];
  for (const part of projectRoot.slice(unc?.[0].length ?? drive?.length ?? root.length).split(windows ? /[\\/]+/ : /\/+/)) {
    if (!part || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.length && parts.at(-1) !== "..") parts.pop();
    else if (!root) parts.push(part);
  }
  const key = (root + parts.join(separator)) || ".";
  return windows ? key.toLowerCase() : key;
}

export function matchingProjectRoot(roots: ReadonlySet<string>, root: string): string | undefined {
  if (roots.has(root)) return root;
  const key = normalizeProjectKey(root);
  for (const candidate of roots) {
    if (normalizeProjectKey(candidate) === key) return candidate;
  }
}

function groupsByKey(groups: ProjectGroup[]): Map<string, ProjectGroup> {
  const result = new Map<string, ProjectGroup>();
  for (const group of groups) {
    const key = normalizeProjectKey(group.projectRoot);
    const existing = result.get(key);
    result.set(key, existing ? {
      ...existing,
      sessions: [...existing.sessions, ...group.sessions],
      latestModified: existing.latestModified > group.latestModified ? existing.latestModified : group.latestModified,
      earliestCreated: existing.earliestCreated < group.earliestCreated ? existing.earliestCreated : group.earliestCreated,
      unreadIds: new Set([...existing.unreadIds, ...group.unreadIds]),
      runningIds: new Set([...existing.runningIds, ...group.runningIds]),
      branches: [...new Set([...existing.branches, ...group.branches])].sort(),
    } : group);
  }
  return result;
}

export function mergeAndOrderProjects({
  filteredGroups, unfilteredGroups, registeredProjects, archivedProjectRoots, pinnedProjects, customOrder, isFiltering,
}: {
  filteredGroups: ProjectGroup[];
  unfilteredGroups: ProjectGroup[];
  registeredProjects: readonly RegisteredProject[];
  archivedProjectRoots: ReadonlySet<string>;
  pinnedProjects: ReadonlySet<string>;
  customOrder: readonly string[];
  isFiltering: boolean;
}) {
  const unfilteredByKey = groupsByKey(unfilteredGroups);
  const unfilteredSessionCountByKey = new Map([...unfilteredByKey].map(([key, group]) => [key, group.sessions.length]));
  const earliestCreatedByKey = new Map([...unfilteredByKey].map(([key, group]) => [key, group.earliestCreated]));
  const merged = filteredGroups === unfilteredGroups ? new Map(unfilteredByKey) : groupsByKey(filteredGroups);
  const archiveKeys = new Set([...archivedProjectRoots].map(normalizeProjectKey));
  const pinnedKeys = new Set([...pinnedProjects].map(normalizeProjectKey));

  for (const { root, createdAt } of registeredProjects) {
    const key = normalizeProjectKey(root);
    const firstSessionCreated = earliestCreatedByKey.get(key);
    if (!firstSessionCreated || createdAt < firstSessionCreated) earliestCreatedByKey.set(key, createdAt);
    if (!unfilteredSessionCountByKey.has(key)) unfilteredSessionCountByKey.set(key, 0);
    if (!isFiltering && !merged.has(key) && !archiveKeys.has(key)) {
      merged.set(key, {
        projectRoot: root,
        displayName: projectBasename(root),
        sessions: [],
        latestModified: createdAt,
        earliestCreated: createdAt,
        unreadIds: new Set(),
        runningIds: new Set(),
        branches: [],
      });
    }
  }

  const archivedProjects: ProjectGroup[] = [];
  const active: [string, ProjectGroup][] = [];
  const orderIndex = new Map(customOrder.map((key, index) => [normalizeProjectKey(key), index]));
  for (const entry of merged) {
    if (archiveKeys.has(entry[0])) archivedProjects.push(entry[1]);
    else active.push(entry);
  }
  active.sort(([a, groupA], [b, groupB]) => {
    const band = Number(pinnedKeys.has(b)) - Number(pinnedKeys.has(a));
    if (band) return band;
    const orderA = orderIndex.get(a) ?? -1;
    const orderB = orderIndex.get(b) ?? -1;
    if (orderA !== orderB) return orderA - orderB;
    const createdA = earliestCreatedByKey.get(a) ?? groupA.earliestCreated;
    const createdB = earliestCreatedByKey.get(b) ?? groupB.earliestCreated;
    return createdB.localeCompare(createdA) || (a < b ? -1 : a > b ? 1 : 0);
  });
  return { activeProjects: active.map(([, group]) => group), archivedProjects, unfilteredSessionCountByKey, earliestCreatedByKey };
}

export function computeReorderedProjectOrder({ bandKeys, customOrder, draggedKey, targetKey, position }: {
  bandKeys: readonly string[];
  customOrder: readonly string[];
  draggedKey: string;
  targetKey: string;
  position: "before" | "after";
}): string[] {
  if (draggedKey === targetKey || !bandKeys.includes(draggedKey) || !bandKeys.includes(targetKey)) return [...customOrder];
  const reordered = bandKeys.filter((key) => key !== draggedKey);
  reordered.splice(reordered.indexOf(targetKey) + Number(position === "after"), 0, draggedKey);
  if (reordered.every((key, index) => key === bandKeys[index])) return [...customOrder];

  const band = new Set(bandKeys);
  let index = 0;
  const order = [...new Map(customOrder.map((key) => [normalizeProjectKey(key), key])).values()]
    .map((key) => band.has(normalizeProjectKey(key)) ? reordered[index++] : key);
  return [...order, ...reordered.slice(index)];
}

export function buildRecentProjectRoots(
  activeProjects: readonly Pick<ProjectGroup, "projectRoot">[],
  sessionRecentProjects: readonly string[],
): string[] {
  const roots = new Map<string, string>();
  for (const root of [...activeProjects.map((group) => group.projectRoot), ...sessionRecentProjects]) {
    const key = normalizeProjectKey(root);
    if (!roots.has(key)) roots.set(key, root);
  }
  return [...roots.values()];
}
