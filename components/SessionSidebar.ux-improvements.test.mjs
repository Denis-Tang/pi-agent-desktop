import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const sidebar = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const sessionSearch = await readFile(new URL("./SessionSearch.tsx", import.meta.url), "utf8");
const chatsMenu = await readFile(new URL("./ChatsSectionMenu.tsx", import.meta.url), "utf8");
const projectViewMenu = await readFile(new URL("./ProjectViewMenu.tsx", import.meta.url), "utf8");
const themeCss = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");

test("1. Copy session ID is wired in the sidebar row menu, menu footer chip, and AppShell topbar More menu", () => {
  assert.match(sidebar, /const copySessionId = useCallback\(async \(\) => \{[\s\S]*copyText\(session\.id\)/);
  assert.match(sidebar, /t\("sidebar\.copySessionId"\)/);
  assert.match(sidebar, /className="session-item-menu-id"/);
  assert.match(sidebar, /ID: \{shortSessionId\(session\.id\)\}/);
  assert.match(appShell, /handleCopyActiveSessionId/);
  assert.match(appShell, /translate\("sidebar\.copySessionId"\)/);
});

test("2. Manual mark as unread/read persists through server sessionUi state and highlights unread rows", () => {
  assert.match(sidebar, /const setSessionsUnread = useCallback\([\s\S]*applySessionUiChange\(\{ action: "set", ids: chunk, unread \}\)/);
  assert.match(sidebar, /t\(isUnread \? "sidebar\.markRead" : "sidebar\.markUnread"\)/);
  assert.match(sidebar, /containsUnread\(node\)/);
  assert.match(sidebar, /fontWeight: isUnread \? "var\(--fw-semibold\)" : "var\(--fw-regular\)"/);
  assert.match(themeCss, /\.session-item\.is-unread \.session-item-title\s*\{/);
  assert.match(appShell, /sidebarActionsRef\.current\?\.toggleSessionUnread\(selectedSession\.id\)/);
});

test("3. Right-click opens the themed DOM session menu on both desktop and web, with keyboard menu navigation", () => {
  assert.match(sidebar, /useMenuNavigation\(menuOpen && Boolean\(menuPos\), menuRef, closeMenu\)/);
  assert.match(sidebar, /openMenuAtPoint\(e\.clientX, e\.clientY\)/);
  assert.match(sidebar, /case "ContextMenu":/);
  assert.match(sidebar, /case "F10":[\s\S]*event\.shiftKey && handlers\.openMenu/);
  assert.match(sidebar, /openMenu: openMenuFromKeyboard/);
});

test("4. Quick status filter bar and one-click Mark all as read (with Undo) are wired across sidebar and section menus", () => {
  assert.match(sidebar, /className="sidebar-status-bar"/);
  assert.match(sidebar, /t\("sidebar\.filterUnread"\)/);
  assert.match(sidebar, /t\("sidebar\.filterRunning"\)/);
  assert.match(sidebar, /markAllSessionsRead\(allUnreadSessionIds\)/);
  assert.match(sidebar, /message: t\("sidebar\.markedAllReadToast", \{ count: targets\.length \}\)/);
  assert.match(chatsMenu, /t\("sidebar\.markAllRead"\)/);
  assert.match(projectViewMenu, /t\("sidebar\.markAllRead"\)/);
});

test("5. Search matches ID/branch/project name, passes archived/unread sets into SessionSearch, and supports keyboard jumping", () => {
  assert.match(sidebar, /matchesSidebarQuery\(session, trimmedSessionQuery, allProjectNameHint\.get\(root\)\)/);
  assert.match(sidebar, /archivedSessionIds=\{archivedSearchSessionIds\}/);
  assert.match(sidebar, /unreadSessionIds=\{effectiveUnreadSessionIds\}/);
  assert.match(sidebar, /onReturnToSearch=\{\(\) => searchInputRef\.current\?\.focus\(\)\}/);
  assert.match(sessionSearch, /data-session-search-result/);
  assert.match(sessionSearch, /if \(event\.key === "ArrowDown"\)/);
  assert.match(sessionSearch, /else if \(event\.key === "ArrowUp"\)/);
});

test("6. Custom project renaming (inline + F2) and Copy project path are wired in SessionSidebar", () => {
  assert.match(sidebar, /applySessionUiChange\(\{ action: "rename-project", projectKey: targetKey, name: nextName \}\)/);
  assert.match(sidebar, /className="sidebar-project-rename-input"/);
  assert.match(sidebar, /copyProjectPath/);
  assert.match(sidebar, /onCopyPath=\{\(\) => void copyProjectPath\(projectMenu\.root\)\}/);
  assert.match(sidebar, /onRenameProject=\{!projectMenu\.archived && !projectMenu\.composer/);
});

test("7. AI title generation from sidebar row menu and double-click title rename are wired", () => {
  assert.match(appShell, /const handleAutoName = useCallback\(async \(sessionIdOverride\?: string\) =>/);
  assert.match(appShell, /onAutoNameSession=\{\(sessionId\) => \{ void handleAutoName\(sessionId\); \}\}/);
  assert.match(sidebar, /t\("title\.generate"\)/);
  assert.match(sidebar, /onDoubleClick=\{!workerRow && !session\.transient/);
});

test("8. Session archive and project archive offer reversible Undo toasts with autoExpire", () => {
  assert.match(sidebar, /const prior = archiving \? sessionUiRef\.current\.snapshot\(\[id\]\) : null/);
  assert.match(sidebar, /applySessionUiChange\(\{ action: "restore", entries: prior \}\)/);
  assert.match(sidebar, /message: t\("sidebar\.archivedProjectToast", \{ name: displayName \}\)/);
  assert.match(sidebar, /restoreProjectRoot\(projectRoot\)/);
  assert.match(sidebar, /autoExpire: true/);
});

test("9. Auto-reveal, Show in sidebar from the topbar menu, and enriched tooltips are wired", () => {
  assert.match(sidebar, /data-session-id=\{session\.id\}/);
  assert.match(sidebar, /revealSession: \(sessionId: string\) =>/);
  assert.match(sidebar, /isLocated \? " is-located" : ""/);
  assert.match(appShell, /handleLocateActiveSession/);
  assert.match(appShell, /translate\("sidebar\.locateInSidebar"\)/);
  assert.match(themeCss, /\.session-item\.is-located\s*\{/);
});

test("the topbar title stays part of the window's drag area", () => {
  // A button there would stop the window from being dragged, or maximized by a
  // double click, on the title text.
  assert.match(appShell, /<div className="app-topbar-title" title=\{topBarTitle\}>\s*<span>\{topBarTitle\}<\/span>/);
});
