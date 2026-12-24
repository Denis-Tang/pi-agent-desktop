/**
 * Pure client-safe helpers for the left session sidebar:
 * - Matching sessions by title, first message, session ID, Git branch, or project name
 * - Filtering sessions by status (all / unread / running)
 * - Resolving server-stored custom project display names
 * - Formatting compact session IDs for menus and notices
 */

import { projectUiIdentity } from "./session-ui-state-shared.ts";
import type { SessionInfo } from "./types.ts";

export type SidebarStatusFilter = "all" | "unread" | "running";

/** Compact prefix (default 8 chars) for display beside copy actions; full IDs stay in tooltips & clipboard. */
export function shortSessionId(id: string, length = 8): string {
  const trimmed = id.trim();
  return trimmed.length > length ? trimmed.slice(0, length) : trimmed;
}

/**
 * Resolve a custom project display name from `sessionUi.state.projectNames`,
 * matching either the canonical projectKey, the project root, or Windows
 * case/slash variants of the root.
 */
export function resolveCustomProjectName(
  projectRoot: string,
  projectKey: string | undefined,
  projectNames: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (!projectNames) return undefined;
  if (projectKey && Object.prototype.hasOwnProperty.call(projectNames, projectKey)) {
    return projectNames[projectKey];
  }
  if (Object.prototype.hasOwnProperty.call(projectNames, projectRoot)) {
    return projectNames[projectRoot];
  }
  const identity = projectUiIdentity(projectRoot);
  for (const [key, name] of Object.entries(projectNames)) {
    if (projectUiIdentity(key) === identity) return name;
  }
  return undefined;
}

/**
 * Returns true when a session matches the sidebar's live query:
 * checks custom name, first message, session ID (full or prefix), Git branch,
 * and optional project display name.
 */
export function matchesSidebarQuery(
  session: Pick<SessionInfo, "id" | "name" | "firstMessage" | "worktreeBranch" | "branch">,
  query: string,
  projectDisplayName?: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if ((session.name ?? "").toLowerCase().includes(q)) return true;
  if (session.firstMessage.toLowerCase().includes(q)) return true;
  if (session.id.toLowerCase().includes(q)) return true;
  if (session.worktreeBranch?.toLowerCase().includes(q)) return true;
  if (session.branch?.toLowerCase().includes(q)) return true;
  if (projectDisplayName?.toLowerCase().includes(q)) return true;
  return false;
}

/**
 * Returns true when a session passes the sidebar's quick status filter.
 * Subagents/side-chats pass if either they or their parent match, so family
 * nesting stays intact when filtering by running or unread.
 */
export function matchesSidebarStatusFilter(
  session: Pick<SessionInfo, "id" | "relation">,
  filter: SidebarStatusFilter,
  sets: {
    unreadIds: ReadonlySet<string>;
    runningIds: ReadonlySet<string>;
    matchingFamilyRootIds?: ReadonlySet<string>;
  },
): boolean {
  if (filter === "all") return true;
  const activeSet = filter === "unread" ? sets.unreadIds : sets.runningIds;
  if (activeSet.has(session.id)) return true;
  if (sets.matchingFamilyRootIds?.has(session.id)) return true;
  return false;
}
