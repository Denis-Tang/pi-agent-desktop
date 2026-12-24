import assert from "node:assert/strict";
import test from "node:test";
import {
  matchesSidebarQuery,
  matchesSidebarStatusFilter,
  resolveCustomProjectName,
  shortSessionId,
} from "./sidebar-session-filter.ts";

const baseSession = {
  id: "9a7b6c5d-1234-4abc-9def-0123456789ab",
  path: "/tmp/s.jsonl",
  cwd: "/workspace/my-app",
  projectRoot: "/workspace/my-app",
  created: "2026-12-01T00:00:00Z",
  modified: "2026-12-02T00:00:00Z",
  firstMessage: "Fix sidebar context menu",
  messageCount: 4,
};

test("shortSessionId returns an 8-char compact prefix or the full string when shorter", () => {
  assert.equal(shortSessionId("9a7b6c5d-1234-4abc-9def-0123456789ab"), "9a7b6c5d");
  assert.equal(shortSessionId("  short  "), "short");
  assert.equal(shortSessionId("abcdef123456", 6), "abcdef");
});

test("resolveCustomProjectName matches by projectKey, exact root, or Windows case/separator identity", () => {
  const projectNames = {
    "/Users/Dev/Alpha": "Alpha Display",
    "C:\\Work\\Beta": "Beta Display",
  };
  assert.equal(resolveCustomProjectName("/Users/Dev/Alpha", "/Users/Dev/Alpha", projectNames), "Alpha Display");
  assert.equal(resolveCustomProjectName("/Users/Dev/Alpha", undefined, projectNames), "Alpha Display");
  assert.equal(resolveCustomProjectName("c:/work/beta/", undefined, projectNames), "Beta Display");
  assert.equal(resolveCustomProjectName("/Users/Dev/Gamma", undefined, projectNames), undefined);
  assert.equal(resolveCustomProjectName("/Users/Dev/Alpha", undefined, undefined), undefined);
});

test("matchesSidebarQuery matches title, firstMessage, session ID, branch, worktreeBranch, and project display name", () => {
  const session = {
    ...baseSession,
    name: "Release Checklist",
    branch: "main",
    worktreeBranch: "feat/sidebar-ux",
  };
  assert.equal(matchesSidebarQuery(session, ""), true);
  assert.equal(matchesSidebarQuery(session, "  "), true);
  assert.equal(matchesSidebarQuery(session, "release"), true);
  assert.equal(matchesSidebarQuery(session, "context menu"), true);
  assert.equal(matchesSidebarQuery(session, "9A7B6C5D"), true);
  assert.equal(matchesSidebarQuery(session, "0123456789ab"), true);
  assert.equal(matchesSidebarQuery(session, "sidebar-ux"), true);
  assert.equal(matchesSidebarQuery(session, "main"), true);
  assert.equal(matchesSidebarQuery(session, "custom alias", "My Custom Alias"), true);
  assert.equal(matchesSidebarQuery(session, "nonexistent", "My Custom Alias"), false);
});

test("matchesSidebarStatusFilter filters sessions by all, unread, running, or matching family root", () => {
  const sets = {
    unreadIds: new Set(["s-unread"]),
    runningIds: new Set(["s-running"]),
    matchingFamilyRootIds: new Set(["s-family"]),
  };

  assert.equal(matchesSidebarStatusFilter({ id: "s-plain" }, "all", sets), true);
  assert.equal(matchesSidebarStatusFilter({ id: "s-unread" }, "unread", sets), true);
  assert.equal(matchesSidebarStatusFilter({ id: "s-plain" }, "unread", sets), false);
  assert.equal(matchesSidebarStatusFilter({ id: "s-running" }, "running", sets), true);
  assert.equal(matchesSidebarStatusFilter({ id: "s-unread" }, "running", sets), false);
  assert.equal(matchesSidebarStatusFilter({ id: "s-family" }, "unread", sets), true);
});
