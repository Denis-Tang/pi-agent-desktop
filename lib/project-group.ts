import { projectUiIdentity, type SessionUiProjectState } from "./session-ui-state-shared.ts";
import type { SessionInfo } from "./types";

/**
 * A project group is the unit rendered as one row in the sidebar's Projects
 * panel: one project (= one repo + all its worktrees, or one non-git dir) plus
 * the sessions that belong to it, plus the derived signal rows need.
 */
export interface ProjectGroup {
  /** Stable key: the project root path, or the cwd for orphan groups. */
  projectRoot: string;
  /** Display name: basename of projectRoot, or the full path for orphans. */
  displayName: string;
  /** Sessions that resolve to this project, in input order. */
  sessions: SessionInfo[];
  /** Most recent `modified` timestamp across the group's sessions, ISO. */
  latestModified: string;
  /** Unread session ids within this group. */
  unreadIds: Set<string>;
  /** Session ids currently running within this group. */
  runningIds: Set<string>;
  /** Branches observed in this group (cwd's `worktreeBranch`), deduped, sorted. */
  branches: string[];
}

function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const trimmed = normalized.replace(/\/+$/, "");
  if (!trimmed) return path;
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

function createGroup(root: string): ProjectGroup {
  return {
    projectRoot: root,
    displayName: basenameOf(root),
    sessions: [],
    latestModified: "",
    unreadIds: new Set<string>(),
    runningIds: new Set<string>(),
    branches: [],
  };
}

/**
 * Group sessions by project root. Sessions without `projectRoot` (older records
 * built before the server started filling it) fall back to their cwd and are
 * still grouped, so a single missing field never fragments the list.
 *
 * Groups are sorted by `latestModified` desc so the most recent activity floats
 * to the top, matching the existing `getRecentProjects()` ordering.
 *
 * `runningIds` and `unreadIds` are passed in as Sets so the caller can keep
 * the canonical state (live SSE for running, localStorage for unread) and we
 * just project them per-group. Identity is preserved by reference for O(1)
 * `has()` checks downstream.
 */
export function groupByProject(
  sessions: SessionInfo[],
  options: { runningIds?: Set<string>; unreadIds?: Set<string>; savedProjects?: Record<string, SessionUiProjectState> } = {},
): ProjectGroup[] {
  const { runningIds, unreadIds, savedProjects } = options;
  const groups = new Map<string, ProjectGroup>();
  const sessionProjectKeys = new Set<string>();

  for (const session of sessions) {
    if (session.workspaceKind === "chat") continue;
    const root = session.projectRoot || session.cwd;
    const identity = projectUiIdentity(root);
    if (session.projectKey) sessionProjectKeys.add(session.projectKey);
    let group = groups.get(identity);
    if (!group) {
      group = createGroup(root);
      groups.set(identity, group);
    }
    group.sessions.push(session);
    if (session.modified > group.latestModified) {
      group.latestModified = session.modified;
    }
    if (runningIds?.has(session.id)) group.runningIds.add(session.id);
    if (unreadIds?.has(session.id)) group.unreadIds.add(session.id);
  }

  for (const group of groups.values()) {
    const branchSet = new Set<string>();
    for (const s of group.sessions) {
      if (s.worktreeBranch) branchSet.add(s.worktreeBranch);
    }
    group.branches = [...branchSet].sort();
  }

  // Add only empty groups. A real session with the same server key takes over
  // even when its recorded path differs in spelling or case.
  const emptyGroups: ProjectGroup[] = [];
  const occupiedRoots = new Set(groups.keys());
  const saved = Object.entries(savedProjects ?? {}).sort(([, a], [, b]) => (b.addedAt ?? 0) - (a.addedAt ?? 0));
  for (const [key, { root, addedAt }] of saved) {
    const identity = projectUiIdentity(root);
    if (addedAt === undefined || occupiedRoots.has(identity) || sessionProjectKeys.has(key)) continue;
    occupiedRoots.add(identity);
    emptyGroups.push(createGroup(root));
  }
  return [...emptyGroups, ...[...groups.values()].sort((a, b) => b.latestModified.localeCompare(a.latestModified))];
}
