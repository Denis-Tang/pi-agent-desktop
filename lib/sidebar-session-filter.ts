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

/** Shorter queries skip session IDs: "12" or "db" occurs by chance in most UUIDs. */
export const MIN_SESSION_ID_QUERY_LENGTH = 6;

/** Whether `query` is long enough to be meant as (part of) a session ID. */
export function isSessionIdQuery(query: string): boolean {
  const q = query.trim();
  return q.length >= MIN_SESSION_ID_QUERY_LENGTH && !/\s/.test(q);
}

/**
 * Returns true when a session matches the sidebar's live query:
 * checks custom name, first message, session ID (6+ characters), Git branch,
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
  if (isSessionIdQuery(q) && session.id.toLowerCase().includes(q)) return true;
  if (session.worktreeBranch?.toLowerCase().includes(q)) return true;
  if (session.branch?.toLowerCase().includes(q)) return true;
  if (projectDisplayName?.toLowerCase().includes(q)) return true;
  return false;
}
