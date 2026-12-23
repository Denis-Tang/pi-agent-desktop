"use client";

import { setTelemetryEnabledOnPage } from "@/lib/telemetry/client";
import { Fragment, useEffect, useLayoutEffect, useMemo, useState, useCallback, useEffectEvent, useRef, useSyncExternalStore, useImperativeHandle, type ReactNode, type Ref } from "react";
import type { SessionInfo, SessionWorkspaceKind } from "@/lib/types";
import { listSessionFamilies, sideChatTitle } from "@/lib/session-family";
import {
  buildSessionTree,
  countTreeDescendants,
  sessionRowTitle,
  NO_USER_TEXT,
  treeContainsSession,
  type SessionTreeNode,
} from "@/lib/sidebar-session-nodes";
import {
  readExpandedSubagentRows,
  serverExpandedSubagentRows,
  setSubagentRowExpanded,
  subscribeExpandedSubagentRows,
} from "@/lib/sidebar-subagent-expansion";
import { dispatchSessionRowContextMenu } from "@/lib/session-row-context-menu";
import { isCloudProjectHint } from "@/lib/cloud-workspace-hint";
import { useWorkerProject, type ProjectWorker } from "./worker-task-text";
import { isWorkerProjectCwdHint } from "@/lib/worker-chat";
import { skillExpansionToCommand } from "@/lib/slash-display";
import { workspaceKeyOf } from "@/lib/workspace-memory";
import { useI18n } from "@/hooks/useI18n";
import { formatCompactRelativeTime, formatRelativeTime } from "@/lib/i18n/format";
import { createPortal } from "react-dom";
import { agentMark, AtelierIcon } from "./AtelierIcon";
import { ProjectPicker, selectValidatedProjectDirectoryNative, validateProjectDirectory, type ValidatedProjectDirectory } from "./ProjectPicker";
import {
  ProjectContextMenu,
  currentCheckout,
  fetchProjectBranchMenu,
  fetchRemoteBranches,
  showNativeProjectBranchMenu,
  showNativeProjectWorktreeMenu,
  type ProjectBranchMenuState,
  type ProjectMenuView,
  type WorktreeEntry,
} from "./ProjectContextMenu";
import { useCloudServerCatalog, type ComposerGitPage, type OpenComposerGitPage, type RemoteTarget } from "./ComposerWorkLocation";
import { RemoteWorkspaceAddMenu, RemoteWorkspaceDialog } from "./RemoteWorkspaceDialog";
import { useProjectRowDrag } from "./RemoteWorkspaceProjectDrag";
import { isScratchRepo, isWorkspaceRepo, onRemoteWorkspaceRequest, remoteWorkspaceKey, useRemoteWorkspaces } from "./remote-workspaces";
import { useProjectWorktreeActions } from "@/hooks/useProjectWorktreeActions";
import { getRecentProjects, PathLabel } from "./path-ui";
import { APP_PREF_KEYS, getPref, getPrefJson, removePref, setPref, setPrefJson } from "@/lib/app-prefs";
import { groupByProject } from "@/lib/project-group";
import { getProjectDisplayName, getProjectDisplayNames } from "@/lib/project-display";
import { notifyDesktop } from "@/lib/desktop-notify";
import { revealItemInDirNative } from "@/lib/desktop-native";
import { isTauriDesktop } from "@/lib/desktop-updater";
import {
  canUseNativeMenu,
  menuPointBelow,
  showNativeMenu,
  type NativeMenuEntry,
  type NativeMenuPoint,
} from "@/lib/desktop-menu";
import { getDesktopPlatform, type DesktopPlatform } from "@/lib/desktop-window";
import { ChatConfirmDialog } from "./ChatConfirmDialog";
import { SessionSearch } from "./SessionSearch";
import { ProjectViewMenu, type ProjectViewMode } from "./ProjectViewMenu";
import { ChatsSectionMenu } from "./ChatsSectionMenu";
import { orderChatFamilies, toggleId, pinnedFirst } from "@/lib/chat-groups";
import { ArchivedProjectsSection } from "./ArchivedProjectsSection";
import { ScheduledSidebarRow } from "./scheduled/ScheduledSidebarRow";
import { ArtifactsSidebarRow } from "./artifacts/ArtifactsSidebarRow";
import { TasksSidebarRow } from "./tasks/TasksSidebarRow";
import { isScheduledRunSession } from "@/hooks/useScheduledTasks";
import { prefetchSessionData } from "@/lib/session-data-cache";
import { isImeComposing } from "@/lib/ime";
import { listenForPanelEscape } from "@/lib/stacked-dialog";
import { appNotify } from "@/lib/notification-store";
import { shortenPath } from "@/lib/display-path";
import { forkFailureMessage } from "@/lib/session-fork-client";
import { useSessionUiState } from "@/hooks/useSessionUiState";
import {
  clearLegacySessionUiFlags,
  hasLegacySessionUiFlags,
  legacySessionUiRequests,
  readLegacySessionUiFlags,
  type LegacySessionUiFlags,
} from "@/lib/session-ui-legacy";
import { MAX_SESSION_UI_IDS_PER_REQUEST, projectUiIdentity, type ProjectMovePosition, type SessionUiStateRequest } from "@/lib/session-ui-state-shared";
import {
  archiveProjectRoot,
  bindArchivedProjects,
  restoreProjectRoot,
  setArchiveExpanded,
  useArchiveExpanded,
  useArchivedProjects,
} from "@/lib/archived-projects";
import { useMenuPlacement } from "@/hooks/useMenuPlacement";
import type { MenuAnchor } from "@/lib/menu-placement";

function isWorkerRow(session: SessionInfo) {
  return session.source === "worker" || isWorkerProjectCwdHint(session.cwd);
}

function sessionListUrl(summary: boolean, force: boolean): string {
  if (summary) return "/api/sessions?summary=1";
  if (force) return "/api/sessions?force=1";
  return "/api/sessions";
}
interface Props {
  selectedSessionId: string | null;
  onSelectSession: (session: SessionInfo, isRestore?: boolean, entryId?: string, blockIndex?: number) => void;
  onNewSession?: (sessionId: string, cwd: string, workspaceKind?: SessionWorkspaceKind) => void;
  onNewRemoteSession?: (target: RemoteTarget) => void;
  initialRemoteTarget?: RemoteTarget | null;
  initialSessionId?: string | null;
  transientWorker?: SessionInfo;
  skipInitialProjectSelection?: boolean;
  onInitialRestoreDone?: () => void;
  refreshKey?: number;
  onSessionDeleted?: (sessionId: string) => void;
  selectedCwd?: string | null;
  openComposerBranchesRef?: Ref<OpenComposerGitPage>;
  onComposerBranchChange?: (branch: { cwd: string; name: string | null } | null) => void;
  onCwdChange?: (
    cwd: string | null,
    projectRoot?: string | null,
    projectKey?: string | null,
    workspaceKind?: SessionWorkspaceKind,
  ) => void;
  onChatWorkspaceCwdChange?: (cwd: string | null) => void;
  onOpenTerminal?: (cwd: string) => void;
  /** Fired when a session that is not currently selected finishes running.
   *  Lets the app play a cross-workspace completion tone. */
  onBackgroundTaskDone?: () => void;
  onRunningSessionIdsChange?: (ids: Set<string>) => void;
  onSessionsChange?: (sessions: SessionInfo[]) => void;
  onProjectsChange?: (projectRoots: string[]) => void;
  headerControls?: ReactNode;
  /** Opens the Scheduled page; the row under New Session is absent without it. */
  onOpenScheduled?: () => void;
  scheduledOpen?: boolean;
  /** Opens the Artifacts page; the row under Scheduled is absent without it. */
  onOpenArtifacts?: () => void;
  artifactsOpen?: boolean;
  onOpenTasks?: () => void;
  tasksOpen?: boolean;
}

interface WorktreeState {
  /** The cwd this data was fetched for — guards against stale responses */
  forCwd: string;
  projectRoot: string;
  /** Stable server-computed identity; never derive OS path semantics here. */
  projectKey: string;
  isGit: boolean;
  /** False when forCwd is a repo subdirectory — the switcher is hidden there
   *  because subdir sessions keep their own project identity */
  isTopLevel: boolean;
  /** Canonical path of the checkout containing forCwd, resolved server-side. */
  currentWorktreePath: string | null;
  worktrees: WorktreeEntry[];
}

interface ProjectSelection {
  root: string;
  key: string;
  kind: SessionWorkspaceKind;
}

// Server error codes with a translation; any other code is shown verbatim.
const FILE_MANAGER_ERROR_KEYS: Record<string, string> = {
  remote: "sidebar.openInExplorerRemoteOnly",
  "unsupported-platform": "sidebar.openInExplorerUnsupported",
};

const SESSION_DETAILS_HYDRATION_DELAY_MS = 750;

function loadUnreadSessionIds(): Set<string> {
  if (typeof window === "undefined") return new Set();
  const parsed = getPrefJson<unknown>(APP_PREF_KEYS.unreadSessionIds);
  if (Array.isArray(parsed)) return new Set(parsed.filter((id): id is string => typeof id === "string"));
  return new Set();
}

function saveUnreadSessionIds(ids: Set<string>): void {
  if (typeof window === "undefined") return;
  if (ids.size === 0) removePref(APP_PREF_KEYS.unreadSessionIds);
  else setPrefJson(APP_PREF_KEYS.unreadSessionIds, [...ids]);
}

function loadProjectViewMode(): ProjectViewMode {
  return getPref(APP_PREF_KEYS.projectViewMode) === "timeline" ? "timeline" : "grouped";
}




const MAX_VISIBLE_PROJECT_SESSIONS = 5;
const MAX_VISIBLE_CHAT_SESSIONS = 5;

const SESSION_LIST_ITEM_HEIGHT = 54;

function focusSidebarTreeRow(current: HTMLElement, offset: number | "first" | "last") {
  const rows = Array.from(
    current.closest(".sidebar-project-tree")?.querySelectorAll<HTMLElement>("[data-sidebar-tree-row]") ?? [],
  );
  if (rows.length === 0) return;
  const index = rows.indexOf(current);
  const next = offset === "first" || index < 0
    ? rows[0]
    : offset === "last"
      ? rows[rows.length - 1]
      : rows[Math.max(0, Math.min(rows.length - 1, index + offset))];
  next.focus();
}

function handleSidebarTreeKeyDown(
  event: React.KeyboardEvent<HTMLElement>,
  handlers: {
    activate?: () => void;
    expand?: () => void;
    collapse?: () => void;
    rename?: () => void;
    requestDelete?: () => void;
  },
) {
  if (event.target !== event.currentTarget || isImeComposing(event)) return;
  const current = event.currentTarget;
  switch (event.key) {
    case "ArrowDown":
      event.preventDefault();
      focusSidebarTreeRow(current, 1);
      break;
    case "ArrowUp":
      event.preventDefault();
      focusSidebarTreeRow(current, -1);
      break;
    case "Home":
      event.preventDefault();
      focusSidebarTreeRow(current, "first");
      break;
    case "End":
      event.preventDefault();
      focusSidebarTreeRow(current, "last");
      break;
    case "ArrowRight":
      event.preventDefault();
      handlers.expand?.();
      break;
    case "ArrowLeft":
      event.preventDefault();
      handlers.collapse?.();
      break;
    case "Enter":
    case " ":
      event.preventDefault();
      handlers.activate?.();
      break;
    case "F2":
      event.preventDefault();
      handlers.rename?.();
      break;
    case "Delete":
      event.preventDefault();
      handlers.requestDelete?.();
      break;
  }
}

// The Chats fold lives in localStorage, which the server cannot read. Reading it
// in a useState initializer made the first client render differ from the
// server HTML (hydration error on the Chats header); useSyncExternalStore
// hydrates with the server value and then switches to the stored one.
const chatsCollapsedListeners = new Set<() => void>();
function subscribeChatsCollapsed(cb: () => void): () => void {
  chatsCollapsedListeners.add(cb);
  return () => { chatsCollapsedListeners.delete(cb); };
}
const readChatsCollapsed = () => getPref(APP_PREF_KEYS.collapsedChats) === "1";
const serverChatsCollapsed = () => false;
function writeChatsCollapsed(collapsed: boolean): void {
  if (collapsed) setPref(APP_PREF_KEYS.collapsedChats, "1");
  else removePref(APP_PREF_KEYS.collapsedChats);
  chatsCollapsedListeners.forEach((cb) => cb());
}

// Keep this section preference separate from per-project folds and archive
// visibility. Like Chats, hydrate with the server snapshot before reading the
// stored value so a collapsed list never causes a hydration mismatch.
const projectsSectionListeners = new Set<() => void>();
// null = not read yet. Once storage or a click sets it, this value is the
// snapshot, so a failed localStorage write cannot make the fold unresponsive.
let projectsSectionCollapsedMemory: boolean | null = null;
function subscribeProjectsSectionCollapsed(cb: () => void): () => void {
  projectsSectionListeners.add(cb);
  return () => { projectsSectionListeners.delete(cb); };
}
function readProjectsSectionCollapsed(): boolean {
  if (projectsSectionCollapsedMemory === null) {
    projectsSectionCollapsedMemory = getPref(APP_PREF_KEYS.collapsedProjectsSection) === "1";
  }
  return projectsSectionCollapsedMemory;
}
const serverProjectsSectionCollapsed = () => false;
function writeProjectsSectionCollapsed(collapsed: boolean): void {
  // Update the snapshot first: setPref/removePref swallow quota/private-mode
  // errors, and the toggle must still work for this session.
  projectsSectionCollapsedMemory = collapsed;
  if (collapsed) setPref(APP_PREF_KEYS.collapsedProjectsSection, "1");
  else removePref(APP_PREF_KEYS.collapsedProjectsSection);
  projectsSectionListeners.forEach((cb) => cb());
}

const NO_LEGACY_UI_FLAGS: LegacySessionUiFlags = {
  pinnedSessionIds: [],
  archivedSessionIds: [],
  pinnedProjectRoots: [],
  archivedProjectRoots: [],
};

export function SessionSidebar({ transientWorker, selectedSessionId, onSelectSession, onNewSession, onNewRemoteSession, initialRemoteTarget, initialSessionId, skipInitialProjectSelection, onInitialRestoreDone, refreshKey, onSessionDeleted, selectedCwd: selectedCwdProp, openComposerBranchesRef, onComposerBranchChange, onCwdChange, onChatWorkspaceCwdChange, onProjectsChange, onBackgroundTaskDone, onRunningSessionIdsChange, onSessionsChange, headerControls, onOpenTerminal, onOpenScheduled, scheduledOpen = false, onOpenArtifacts, artifactsOpen = false, onOpenTasks, tasksOpen = false }: Props) {
  const { t } = useI18n();
  const remoteWorkspaces = useRemoteWorkspaces();
  const { catalog: remoteCatalog, openCatalog: loadRemoteCatalog } = useCloudServerCatalog();
  useEffect(() => {
    if (!onNewRemoteSession || !remoteWorkspaces.length || remoteCatalog !== undefined) return;
    const timer = window.setTimeout(loadRemoteCatalog, 0);
    return () => window.clearTimeout(timer);
  }, [loadRemoteCatalog, onNewRemoteSession, remoteCatalog, remoteWorkspaces.length]);
  const [addProjectButton, setAddProjectButton] = useState<HTMLButtonElement | null>(null);
  const [remoteDialog, setRemoteDialog] = useState<{ serverId: string } | null>(null);
  const closeAddProject = useCallback(() => setAddProjectButton(null), []);
  const closeRemoteDialog = useCallback(() => setRemoteDialog(null), []);
  const openRemoteDialog = (serverId = "") => {
    if (!onNewRemoteSession) return;
    loadRemoteCatalog();
    setRemoteDialog({ serverId });
  };
  const onRemoteRequest = useEffectEvent(openRemoteDialog);
  useEffect(() => onRemoteWorkspaceRequest(onRemoteRequest), []);
  const [allSessions, setAllSessions] = useState<SessionInfo[]>([]);
  const isCloudWorkspaceHint = useMemo(() => {
    // A just-started task may not have its canonical project path yet.
    const workers = new Set(allSessions.filter(isWorkerRow).map((session) => session.cwd));
    if (transientWorker) workers.add(transientWorker.cwd);
    return (cwd?: string | null) => isCloudProjectHint(cwd) || (cwd != null && workers.has(cwd));
  }, [allSessions, transientWorker]);
  const [chatWorkspaceCwd, setChatWorkspaceCwd] = useState<string | null>(null);
  // Same fold model as a project: folding drops the extra pages, so the next
  // unfold starts again from the first five chats.
  const chatsCollapsed = useSyncExternalStore(subscribeChatsCollapsed, readChatsCollapsed, serverChatsCollapsed);
  const projectsSectionCollapsed = useSyncExternalStore(
    subscribeProjectsSectionCollapsed, readProjectsSectionCollapsed, serverProjectsSectionCollapsed,
  );
  const [chatSessionPages, setChatSessionPages] = useState(() => {
    const stored = getPrefJson<unknown>(APP_PREF_KEYS.chatSessionPages);
    return typeof stored === "number" && Number.isInteger(stored) && stored > 0 ? stored : 0;
  });
  // Pins and archive of sessions, chats and projects live in the server's
  // `pi-web-session-state.json` (#272), never in localStorage: the desktop
  // webview's storage belongs to one `127.0.0.1:<port>` origin, and a new port
  // after an upgrade lost every pin. Chats and project sessions share the id
  // space; a project's pinned sessions come first in it (S2), project sessions
  // archived one by one (#200) leave for a "Show archived" fold at its end,
  // and pinned projects sit above the others.
  const sessionUi = useSessionUiState();
  // What an older build left in localStorage: shown until the server holds it,
  // then migrated and cleared (lib/session-ui-legacy.ts).
  const [legacyUiFlags, setLegacyUiFlags] = useState<LegacySessionUiFlags>(readLegacySessionUiFlags);
  const legacyMigrationStartedRef = useRef(false);
  const uiFlags = useMemo(() => {
    const pinned = new Set<string>(legacyUiFlags.pinnedSessionIds);
    const archived = new Set<string>(legacyUiFlags.archivedSessionIds);
    const projects = new Set(legacyUiFlags.pinnedProjectRoots.map(projectUiIdentity));
    const archivedProjects = new Set<string>(legacyUiFlags.archivedProjectRoots);
    for (const [id, entry] of Object.entries(sessionUi.state.sessions)) {
      if (entry.pinnedAt !== undefined) pinned.add(id);
      if (entry.archivedAt !== undefined) archived.add(id);
    }
    for (const entry of Object.values(sessionUi.state.projects)) {
      if (entry.pinnedAt !== undefined) projects.add(projectUiIdentity(entry.root));
    }
    for (const entry of Object.values(sessionUi.state.archivedProjects ?? {})) archivedProjects.add(entry.root);
    return { pinned, archived, projects, archivedProjects };
  }, [legacyUiFlags, sessionUi.state]);
  const pinnedChats = uiFlags.pinned;
  const archivedChats = uiFlags.archived;
  const pinnedSessions = uiFlags.pinned;
  const archivedSessions = uiFlags.archived;
  const pinnedProjects = uiFlags.projects;
  const [showArchivedChats, setShowArchivedChats] = useState(false);
  // S6: the project whose sessions the confirmation would delete.
  const [projectSessionsDelete, setProjectSessionsDelete] = useState<{ root: string; name: string; ids: string[]; kept: number } | null>(null);
  const [projectSessionsDeleting, setProjectSessionsDeleting] = useState(false);
  const [projectSessionsDeleteError, setProjectSessionsDeleteError] = useState<string | null>(null);
  const [projectsShowingArchived, setProjectsShowingArchived] = useState<Set<string>>(() => new Set());
  const [chatsMenuOpen, setChatsMenuOpen] = useState(false);
  const [chatsMenuPos, setChatsMenuPos] = useState<{ top: number; left: number } | null>(null);
  const chatsMenuRef = useRef<HTMLDivElement>(null);
  const chatsMenuButtonRef = useRef<HTMLButtonElement>(null);
  // Tracked in a ref only: the version is compared against the polled value to
  // decide whether the list needs reloading, and no render reads it.
  const sessionListVersionRef = useRef<number | null>(null);
  const sessionLoadIdRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
  const [homeDir, setHomeDir] = useState<string>("");
  // On macOS the native traffic lights float over this header. The mac-inset
  // class keeps its control row 48px tall so it shares the lights' centre line.
  const [desktopPlatform, setDesktopPlatform] = useState<DesktopPlatform>(null);
  useEffect(() => {
    if (isTauriDesktop()) setDesktopPlatform(getDesktopPlatform());
  }, []);
  const [sessionQuery, setSessionQuery] = useState("");
  // Content search (server-side, across every session) vs. the default title
  // filter over the loaded project tree. Enter engages it; clearing the box
  // (Escape or the clear button) drops back to the title filter.
  const [contentSearch, setContentSearch] = useState(false);
  // Worktree switcher state
  const [worktreeState, setWorktreeState] = useState<WorktreeState | null>(null);
  const lastNotifiedProjectRef = useRef<{
    cwd: string | null;
    key: string | null;
    kind: SessionWorkspaceKind;
  } | null>(null);

  // The checked-out worktree for the current selection (falls back to the
  // project's main worktree when the selection is not itself a worktree).
  // Prefers the server-resolved currentWorktreePath: the browser cannot apply
  // Node path rules, so a raw comparison misses on Windows.
  const currentWorktree = worktreeState
    ? worktreeState.worktrees.find((worktree) => worktree.path === selectedCwd)
      ?? (worktreeState.forCwd === selectedCwd && worktreeState.currentWorktreePath
        ? worktreeState.worktrees.find((worktree) => worktree.path === worktreeState.currentWorktreePath)
        : undefined)
      ?? worktreeState.worktrees.find((worktree) => worktree.isMain)
    : undefined;
  const currentWorktreePath = currentWorktree?.path ?? null;
  const composerBranchName = worktreeState?.forCwd === selectedCwd ? currentWorktree?.branch ?? null : null;
  useEffect(() => {
    onComposerBranchChange?.(selectedCwd ? { cwd: selectedCwd, name: composerBranchName } : null);
  }, [composerBranchName, onComposerBranchChange, selectedCwd]);

  /** Chat detection always comes from server-provided identity or the exact
   *  chat cwd the server returned. The browser never derives the hidden path. */
  const isChatCwd = useCallback((cwd: string | null): boolean => {
    if (!cwd) return false;
    if (chatWorkspaceCwd && cwd === chatWorkspaceCwd) return true;
    return allSessions.some((session) => session.workspaceKind === "chat" && session.cwd === cwd);
  }, [allSessions, chatWorkspaceCwd]);
  const selectedCwdIsChat = selectedCwd ? isChatCwd(selectedCwd) : false;

  /** Resolve the project root for a cwd from the freshest data available */
  const projectRootFor = useCallback((cwd: string | null): string | null => {
    if (!cwd) return null;
    if (isChatCwd(cwd)) return null;
    if (isCloudWorkspaceHint(cwd)) return cwd;
    if (worktreeState && worktreeState.forCwd === cwd) return worktreeState.projectRoot;
    // Any path in the loaded worktree list belongs to that project — covers
    // worktrees without sessions, so switching to them keeps the row mounted.
    // Only for a top-level checkout: a repo subfolder's list also holds the
    // parent repo, which keeps its own project identity.
    if (worktreeState?.isTopLevel && worktreeState.worktrees.some((w) => w.path === cwd)) return worktreeState.projectRoot;
    const match = allSessions.find((s) => s.cwd === cwd);
    return match?.projectRoot ?? cwd;
  }, [allSessions, isChatCwd, isCloudWorkspaceHint, worktreeState]);
  // Branch currently being checked out (name shown dimmed with a spinner)
  const [wtSwitchingBranch, setWtSwitchingBranch] = useState<string | null>(null);
  // Ticked by the poll/focus effect below so the worktree row reflects
  // branches checked out outside pi (terminal, IDE) without a manual reload.
  const [wtPollTick, setWtPollTick] = useState(0);
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => {
    const stored = getPrefJson<unknown>(APP_PREF_KEYS.collapsedProjects);
    return Array.isArray(stored)
      ? new Set(stored.filter((root): root is string => typeof root === "string"))
      : new Set();
  });
  const [projectsShowingAllSessions, setProjectsShowingAllSessions] = useState<Set<string>>(() => {
    const stored = getPrefJson<unknown>(APP_PREF_KEYS.expandedProjects);
    // A saved page count was not a choice to open the entire list.
    return new Set(Array.isArray(stored) ? stored.filter((root): root is string => typeof root === "string") : []);
  });
  const archivedProjectRoots = useArchivedProjects();
  const archiveExpanded = useArchiveExpanded();
  // Archived projects open folded; this holds the ones unfolded this visit.
  const [expandedArchivedProjects, setExpandedArchivedProjects] = useState<Set<string>>(() => new Set());
  const [projectViewMode, setProjectViewMode] = useState<ProjectViewMode>(loadProjectViewMode);
  const [projectViewMenuOpen, setProjectViewMenuOpen] = useState(false);
  const [projectViewMenuPos, setProjectViewMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [projectViewMenuAnchor, setProjectViewMenuAnchor] = useState<MenuAnchor | null>(null);
  const projectViewMenuRef = useRef<HTMLDivElement>(null);
  const projectViewMenuButtonRef = useRef<HTMLButtonElement>(null);
  const [projectMenu, setProjectMenu] = useState<{ root: string; archived?: boolean; composer?: ComposerGitPage } | null>(null);
  const [projectMenuPos, setProjectMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [projectPathHint, setProjectPathHint] = useState<{ root: string; top: number; left: number; height: number } | null>(null);
  const projectPathHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideProjectPathHint = useCallback(() => {
    if (projectPathHintTimerRef.current !== null) clearTimeout(projectPathHintTimerRef.current);
    projectPathHintTimerRef.current = null;
    setProjectPathHint(null);
  }, []);
  const scheduleProjectPathHint = useCallback((target: HTMLElement, root: string) => {
    hideProjectPathHint();
    if (projectMenu) return;
    projectPathHintTimerRef.current = setTimeout(() => {
      projectPathHintTimerRef.current = null;
      if (!target.isConnected) return;
      const row = target.closest<HTMLElement>(".sidebar-project-tree-row");
      const sidebar = target.closest<HTMLElement>(".session-sidebar");
      if (!row || !sidebar) return;
      const rowRect = row.getBoundingClientRect();
      setProjectPathHint({ root, top: rowRect.top, left: sidebar.getBoundingClientRect().right, height: rowRect.height });
    }, 350);
  }, [hideProjectPathHint, projectMenu]);
  useEffect(() => {
    window.addEventListener("scroll", hideProjectPathHint, true);
    window.addEventListener("resize", hideProjectPathHint);
    window.addEventListener("pointerdown", hideProjectPathHint, true);
    return () => {
      window.removeEventListener("scroll", hideProjectPathHint, true);
      window.removeEventListener("resize", hideProjectPathHint);
      window.removeEventListener("pointerdown", hideProjectPathHint, true);
      if (projectPathHintTimerRef.current !== null) clearTimeout(projectPathHintTimerRef.current);
    };
  }, [hideProjectPathHint]);
  const [projectMenuAnchor, setProjectMenuAnchor] = useState<MenuAnchor | null>(null);
  const [projectBranchMenu, setProjectBranchMenu] = useState<ProjectBranchMenuState | null>(null);
  const [projectMenuView, setProjectMenuView] = useState<ProjectMenuView>("actions");
  const [projectBranchLoading, setProjectBranchLoading] = useState(false);
  // "Open in file manager" on a project row. Only the server can raise a
  // file-manager window, and only when the browser runs on that same machine,
  // so the browser asks once and the menu shows the entry only where it works;
  // the desktop shell reveals natively through revealItemInDirNative instead.
  const [fileManagerAvailability, setFileManagerAvailability] = useState<{ supported: boolean; reason: string | null; platform: string } | null>(null);
  const [projectRevealError, setProjectRevealError] = useState<string | null>(null);
  useEffect(() => {
    if (isTauriDesktop()) return;
    let cancelled = false;
    fetch("/api/open-in-explorer")
      .then((res) => res.ok ? res.json() as Promise<{ supported: boolean; reason: string | null; platform: string }> : null)
      .then((data) => { if (!cancelled && data) setFileManagerAvailability(data); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);
  const revealProjectInFileManager = useCallback(async (root: string) => {
    setProjectRevealError(null);
    if (isTauriDesktop()) {
      try {
        await revealItemInDirNative(root);
        setProjectMenu(null);
      } catch (e) {
        setProjectRevealError(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    try {
      const res = await fetch("/api/open-in-explorer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: root }),
      });
      if (res.ok) {
        setProjectMenu(null);
        return;
      }
      const data = await res.json().catch(() => ({})) as { error?: string };
      const key = FILE_MANAGER_ERROR_KEYS[data.error ?? ""];
      setProjectRevealError(key ? t(key) : (data.error ?? `HTTP ${res.status}`));
    } catch (e) {
      setProjectRevealError(e instanceof Error ? e.message : String(e));
    }
  }, [t]);
  const fileManagerPlatform = isTauriDesktop()
    ? (desktopPlatform === "macos" ? "darwin" : desktopPlatform === "windows" ? "win32" : "linux")
    : fileManagerAvailability?.platform;
  const revealProjectLabel = t(
    fileManagerPlatform === "darwin"
      ? "sidebar.openInFinder"
      : fileManagerPlatform === "win32"
        ? "sidebar.openInExplorer"
        : "sidebar.openInFileManager",
  );
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  // The chat whose conversation is being copied into a project (the picker is open for it).
  const [continueChat, setContinueChat] = useState<SessionInfo | null>(null);
  useEffect(() => {
    if (!continueChat) return;
    return listenForPanelEscape(document, () => setContinueChat(null));
  }, [continueChat]);
  useEffect(() => {
    if (!projectPickerOpen) return;
    return listenForPanelEscape(document, () => setProjectPickerOpen(false));
  }, [projectPickerOpen]);
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  const [suppressedCompletionSessionIds, setSuppressedCompletionSessionIds] = useState<Set<string>>(() => new Set());
  const [unreadSessionIds, setUnreadSessionIds] = useState<Set<string>>(() => loadUnreadSessionIds());
  const previousRunningSessionIdsRef = useRef<Set<string>>(new Set());
  const previousSuppressedCompletionSessionIdsRef = useRef<Set<string>>(new Set());
  // Once polling has delivered a snapshot it is the source of truth for
  // running state; late /api/sessions responses must not overwrite it.
  const sseAuthoritativeRef = useRef(false);
  const detailsHydrationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Overlay-style scrollbar: `is-scrolling` shows the thumb only while the
  // project tree is actually scrolling.
  const listScrollHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const handleListScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    e.currentTarget.classList.add("is-scrolling");
    if (listScrollHideTimerRef.current) clearTimeout(listScrollHideTimerRef.current);
    listScrollHideTimerRef.current = setTimeout(() => {
      listScrollRef.current?.classList.remove("is-scrolling");
      listScrollHideTimerRef.current = null;
    }, 800);
  }, []);
  useEffect(() => () => {
    if (listScrollHideTimerRef.current) clearTimeout(listScrollHideTimerRef.current);
  }, []);

  const loadSessions = useCallback(async (showLoading = false, force = false, summary = false) => {
    const loadId = ++sessionLoadIdRef.current;
    try {
      if (showLoading) setLoading(true);
      const res = await fetch(sessionListUrl(summary, force), {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as {
        sessions: SessionInfo[];
        sessionListVersion: number;
        runningSessionIds?: string[];
        completionNotificationSuppressedSessionIds?: string[];
        chatWorkspaceCwd?: string | null;
      };
      if (loadId !== sessionLoadIdRef.current) return;
      sessionListVersionRef.current = data.sessionListVersion;
      setAllSessions(data.sessions);
      setChatWorkspaceCwd(data.chatWorkspaceCwd ?? null);
      // Treat the fetched running set as an initial fallback only. Once the
      // live SSE stream is connected, a slow session-list fetch cannot overwrite it.
      if (!sseAuthoritativeRef.current) {
        setRunningSessionIds(new Set(data.runningSessionIds ?? []));
        setSuppressedCompletionSessionIds(new Set(data.completionNotificationSuppressedSessionIds ?? []));
      }
      // Drop markers for deleted sessions and for subagents, whose completion
      // is intentionally silent even if an older client marked them unread.
      const unreadEligibleIds = new Set(
        data.sessions
          .filter((session) => session.relation?.kind !== "subagent")
          .map((session) => session.id),
      );
      setUnreadSessionIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set([...prev].filter((id) => unreadEligibleIds.has(id)));
        return next.size === prev.size ? prev : next;
      });
      setError(null);
    } catch (e) {
      if (loadId === sessionLoadIdRef.current) setError(String(e));
    } finally {
      if (loadId === sessionLoadIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    // The server always returns the hidden cwd. Do not publish the initial
    // null before the first list load, or it would overwrite the shell's
    // earlier /api/chat-workspace answer.
    if (chatWorkspaceCwd) onChatWorkspaceCwdChange?.(chatWorkspaceCwd);
  }, [chatWorkspaceCwd, onChatWorkspaceCwdChange]);

  const initialLoadDone = useRef(false);
  useEffect(() => {
    const isFirst = !initialLoadDone.current;
    initialLoadDone.current = true;
    let active = true;

    if (isFirst) {
      // Header/stat metadata is enough to select the URL session and paint the
      // sidebar. Hydrate exact counts, names, and first messages once the
      // selected chat has had a chance to start loading.
      void loadSessions(true, false, true).then(() => {
        if (!active) return;
        detailsHydrationTimerRef.current = setTimeout(() => {
          detailsHydrationTimerRef.current = null;
          if (active) void loadSessions(false, true);
        }, SESSION_DETAILS_HYDRATION_DELAY_MS);
      });
    } else {
      void loadSessions(false, true);
    }

    return () => {
      active = false;
      if (detailsHydrationTimerRef.current) {
        clearTimeout(detailsHydrationTimerRef.current);
        detailsHydrationTimerRef.current = null;
      }
    };
  }, [loadSessions, refreshKey]);

  // Persist unread markers so they survive a browser refresh before the user
  // has actually opened the completed session.
  useEffect(() => {
    saveUnreadSessionIds(unreadSessionIds);
  }, [unreadSessionIds]);

  useEffect(() => {
    if (collapsedProjects.size === 0) removePref(APP_PREF_KEYS.collapsedProjects);
    else setPrefJson(APP_PREF_KEYS.collapsedProjects, [...collapsedProjects]);
  }, [collapsedProjects]);

  const { apply: applySessionUi, synced: sessionUiSynced } = sessionUi;
  const sessionUiRef = useRef(sessionUi);
  sessionUiRef.current = sessionUi;
  const sessionUiErrorRef = useRef<string | null>(null);
  sessionUiErrorRef.current = sessionUi.error;
  const applySessionUiChange = useCallback((request: SessionUiStateRequest) => {
    void applySessionUi(request).then((ok) => {
      if (!ok) appNotify.error({ message: t("sidebar.uiStateFailed", { error: sessionUiErrorRef.current ?? "unknown error" }) });
    });
  }, [applySessionUi, t]);
  const toggleSessionPin = useCallback((id: string) => {
    applySessionUiChange({ action: "set", ids: [id], pinned: !uiFlags.pinned.has(id) });
  }, [applySessionUiChange, uiFlags]);
  const toggleSessionArchive = useCallback((id: string) => {
    applySessionUiChange({ action: "set", ids: [id], archived: !uiFlags.archived.has(id) });
  }, [applySessionUiChange, uiFlags]);
  const toggleProjectPin = useCallback((root: string) => {
    const pinned = pinnedProjects.has(projectUiIdentity(root));
    applySessionUiChange({ action: "pin-project", projectKey: root, root, pinned: !pinned });
  }, [applySessionUiChange, pinnedProjects]);

  // The project archive store (also read by AppShell) follows the server state.
  useEffect(() => {
    bindArchivedProjects(sessionUiSynced ? uiFlags.archivedProjects : null, applySessionUi);
  }, [applySessionUi, sessionUiSynced, uiFlags.archivedProjects]);
  useEffect(() => () => bindArchivedProjects(null, null), []);

  // One-time move of an older build's localStorage flags into the server state.
  // A failed write keeps them for the next launch rather than retrying in a loop.
  useEffect(() => {
    if (!sessionUiSynced || legacyMigrationStartedRef.current || !hasLegacySessionUiFlags(legacyUiFlags)) return;
    legacyMigrationStartedRef.current = true;
    const flags = legacyUiFlags;
    void Promise.all(legacySessionUiRequests(flags).map((request) => applySessionUi(request))).then((results) => {
      if (!results.every(Boolean)) return;
      clearLegacySessionUiFlags();
      setLegacyUiFlags(NO_LEGACY_UI_FLAGS);
    });
  }, [applySessionUi, legacyUiFlags, sessionUiSynced]);

  useEffect(() => {
    if (chatSessionPages === 0) removePref(APP_PREF_KEYS.chatSessionPages);
    else setPrefJson(APP_PREF_KEYS.chatSessionPages, chatSessionPages);
  }, [chatSessionPages]);

  useEffect(() => {
    if (projectsShowingAllSessions.size === 0) removePref(APP_PREF_KEYS.expandedProjects);
    else setPrefJson(APP_PREF_KEYS.expandedProjects, [...projectsShowingAllSessions]);
  }, [projectsShowingAllSessions]);

  useEffect(() => {
    // Live running status via SSE — no polling. The server pushes the current
    // set of running session ids whenever any session starts/stops working.
    let source: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;

    const connect = () => {
      if (closed) return;
      source?.close();
      source = new EventSource("/api/agent/running/events");
      source.onmessage = async (e) => {
        try {
          const data = JSON.parse(e.data) as {
            type?: string;
            runningSessionIds?: string[];
            completionNotificationSuppressedSessionIds?: string[];
            sessionListVersion?: number;
            sessionUiStateRevision?: number | null;
          };
          if (data.type === "running") {
            sseAuthoritativeRef.current = true;
            setRunningSessionIds(new Set(data.runningSessionIds ?? []));
            setSuppressedCompletionSessionIds(new Set(data.completionNotificationSuppressedSessionIds ?? []));
            sessionUiRef.current.noteRevision(data.sessionUiStateRevision);
          }
          if (typeof data.sessionListVersion === "number"
            && data.sessionListVersion !== sessionListVersionRef.current) {
            // Another window/process changed the list; reuse the invalidated
            // server cache instead of forcing a fresh scan.
            await loadSessions();
          }
        } catch {
          // ignore malformed frames
        }
      };
      source.onerror = () => {
        // Force a fresh connection after prolonged failures; EventSource alone
        // can stall after local server restarts in the desktop shell.
        if (source?.readyState === EventSource.CLOSED) {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(connect, 1_500);
        }
      };
    };

    connect();
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      connect();
      // Pins/archive may have changed in another window while this one was hidden.
      void sessionUiRef.current.refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", connect);

    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", connect);
      source?.close();
    };
  }, [loadSessions]);

  useEffect(() => {
    if (!projectMenu || projectMenu.composer) return;
    const handler = (e: MouseEvent) => {
      const suggestionsId = projectMenuRef.current?.querySelector('[role="combobox"]')?.getAttribute("aria-controls");
      if (suggestionsId && document.getElementById(suggestionsId)?.contains(e.target as Node)) return;
      if (projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) {
        setProjectMenu(null);
        setProjectMenuPos(null);
        setProjectBranchMenu(null);
        setProjectMenuView("actions");
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [projectMenu]);

  useEffect(() => {
    if (!projectViewMenuOpen || !projectViewMenuPos) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (projectViewMenuRef.current?.contains(target)) return;
      if (projectViewMenuButtonRef.current?.contains(target)) return;
      setProjectViewMenuOpen(false);
      setProjectViewMenuPos(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isImeComposing(event)) {
        event.preventDefault();
        setProjectViewMenuOpen(false);
        setProjectViewMenuPos(null);
      }
    };
    const closeOnViewportChange = () => {
      setProjectViewMenuOpen(false);
      setProjectViewMenuPos(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", closeOnViewportChange, true);
    window.addEventListener("resize", closeOnViewportChange);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", closeOnViewportChange, true);
      window.removeEventListener("resize", closeOnViewportChange);
    };
  }, [projectViewMenuOpen, projectViewMenuPos]);

  useEffect(() => {
    if (!chatsMenuOpen || !chatsMenuPos) return;
    const close = () => {
      setChatsMenuOpen(false);
      setChatsMenuPos(null);
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (chatsMenuRef.current?.contains(target)) return;
      if (chatsMenuButtonRef.current?.contains(target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isImeComposing(event)) {
        event.preventDefault();
        close();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [chatsMenuOpen, chatsMenuPos]);

  useEffect(() => {
    onRunningSessionIdsChange?.(runningSessionIds);
  }, [onRunningSessionIdsChange, runningSessionIds]);

  useEffect(() => {
    onSessionsChange?.(allSessions);
  }, [allSessions, onSessionsChange]);

  useEffect(() => {
    const previous = previousRunningSessionIdsRef.current;
    const completedInBackground = [...previous].filter((id) => !runningSessionIds.has(id) && id !== selectedSessionId);
    const knownSubagentIds = new Set(
      allSessions
        .filter((session) => session.relation?.kind === "subagent")
        .map((session) => session.id),
    );
    // A scheduled run says how it ended (and what failed) through its own notification.
    const knownScheduledIds = new Set(
      allSessions
        .filter((session) => session.relation?.kind === "scheduled")
        .map((session) => session.id),
    );
    const completedWithNotifications = completedInBackground.filter(
      (id) => !previousSuppressedCompletionSessionIdsRef.current.has(id)
        && !suppressedCompletionSessionIds.has(id)
        && !knownSubagentIds.has(id)
        && !knownScheduledIds.has(id)
        && !isScheduledRunSession(id),
    );
    const newlyRunning = [...runningSessionIds].filter((id) => !previous.has(id));

    if (completedWithNotifications.length > 0 || newlyRunning.length > 0) {
      setUnreadSessionIds((prev) => {
        const next = new Set(prev);
        runningSessionIds.forEach((id) => next.delete(id));
        completedWithNotifications.forEach((id) => next.add(id));
        return next;
      });
    }
    const hasUnlistedRunningSession = newlyRunning.some(
      (id) => !allSessions.some((session) => session.id === id),
    );
    if (completedInBackground.length > 0 || hasUnlistedRunningSession) {
      loadSessions(false, true);
    }
    if (completedWithNotifications.length > 0) {
      onBackgroundTaskDone?.();
      const sessionName = (id: string) => {
        const session = allSessions.find((item) => item.id === id);
        return session?.name || session?.firstMessage || id.slice(0, 8);
      };
      for (const id of completedWithNotifications) {
        void notifyDesktop({
          title: "Pi Agent",
          body: `Finished: ${sessionName(id)}`,
        });
      }
    }

    previousRunningSessionIdsRef.current = runningSessionIds;
    previousSuppressedCompletionSessionIdsRef.current = suppressedCompletionSessionIds;
  }, [runningSessionIds, suppressedCompletionSessionIds, selectedSessionId, loadSessions, allSessions, onBackgroundTaskDone]);

  // A session that just started running has no row yet: pi had not flushed it
  // to disk when the list was last fetched. /api/sessions merges live runs, so
  // one refetch per unknown id is enough to make it appear mid-stream instead
  // of only when the turn ends.
  const refetchedRunningIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const known = new Set(allSessions.map((s) => s.id));
    const missing = [...runningSessionIds].filter(
      (id) => !known.has(id) && !refetchedRunningIdsRef.current.has(id),
    );
    if (missing.length === 0) return;
    missing.forEach((id) => refetchedRunningIdsRef.current.add(id));
    void loadSessions(false);
  }, [runningSessionIds, allSessions, loadSessions]);

  useEffect(() => {
    if (!selectedSessionId) return;
    setUnreadSessionIds((prev) => {
      if (!prev.has(selectedSessionId)) return prev;
      const next = new Set(prev);
      next.delete(selectedSessionId);
      return next;
    });
  }, [selectedSessionId]);

  useEffect(() => {
    fetch("/api/home").then((r) => r.json()).then((d: { home?: string; telemetryEnabled?: boolean }) => {
      setTelemetryEnabledOnPage(d.telemetryEnabled === true);
      if (d.home) setHomeDir(d.home);
    }).catch(() => {});
  }, []);

  const restoredRef = useRef(false);

  const projectSelection = useCallback((root: string, key: string, kind: SessionWorkspaceKind = "project"): ProjectSelection => ({
    root,
    key,
    kind,
  }), []);

  /** Resolve both display root and stable identity from server-provided data. */
  const projectFor = useCallback((cwd: string | null): ProjectSelection | null => {
    if (!cwd) return null;
    if (isChatCwd(cwd)) return projectSelection(cwd, cwd, "chat");
    // Custom-path identity validation lives in ProjectPicker (the extraction
    // boundary this file's sentinel test guards); identity here resolves from
    // server-provided worktree and session data only.
    if (worktreeState && worktreeState.forCwd === cwd) {
      return projectSelection(worktreeState.projectRoot, worktreeState.projectKey);
    }
    // Any path in the loaded worktree list belongs to that project — covers
    // worktrees without sessions, so switching to them keeps the row mounted.
    // Only for a top-level checkout: a repo subfolder's list also holds the
    // parent repo, which keeps its own project identity.
    if (worktreeState?.isTopLevel && worktreeState.worktrees.some((w) => w.path === cwd)) {
      return projectSelection(worktreeState.projectRoot, worktreeState.projectKey);
    }
    const match = allSessions.find((session) => (
      session.cwd === cwd || (session.projectRoot ?? session.cwd) === cwd
    ));
    if (match?.workspaceKind === "chat") {
      return projectSelection(match.cwd, match.cwd, "chat");
    }
    return match
      ? projectSelection(match.projectRoot ?? match.cwd, workspaceKeyOf(match))
      : projectSelection(cwd, cwd);
  }, [worktreeState, allSessions, isChatCwd, projectSelection]);

  // Selecting a directory is also the explicit "add project" action. If the
  // project was previously removed from the sidebar, make it visible again
  // without touching any of the session files discovered for that directory.
  const activateProject = useCallback((cwd: string) => {
    restoreProjectRoot(projectRootFor(cwd) ?? cwd);
    setSelectedCwd(cwd);
  }, [projectRootFor]);

  // Notify parent only when the effective cwd actually changes (not when
  // projectRootFor identity changes due to session/worktree refreshes).
  useEffect(() => {
    const project = projectFor(selectedCwd);
    const previous = lastNotifiedProjectRef.current;
    const kind = project?.kind ?? "project";
    if (previous?.cwd === selectedCwd && previous.key === (project?.key ?? null) && previous.kind === kind) return;
    lastNotifiedProjectRef.current = { cwd: selectedCwd, key: project?.key ?? null, kind };
    onCwdChange?.(
      selectedCwd,
      project?.root ?? null,
      project?.key ?? null,
      project?.kind,
    );
  }, [selectedCwd, onCwdChange, projectFor]);

  // Sync the worktree switcher to the selected session's cwd. Sessions of all
  // worktrees in a project share one list, so clicking a session from another
  // worktree should move the effective cwd there. Only fires when the prop
  // value changes, so a manual switcher change is not snapped back.
  const lastSyncedCwdPropRef = useRef<string | null>(null);
  useEffect(() => {
    if (selectedCwdProp && selectedCwdProp !== lastSyncedCwdPropRef.current) {
      lastSyncedCwdPropRef.current = selectedCwdProp;
      setSelectedCwd(selectedCwdProp);
    }
  }, [selectedCwdProp]);

  // Load worktrees for the current effective cwd
  const [wtRefreshKey, setWtRefreshKey] = useState(0);
  useLayoutEffect(() => {
    if (!selectedCwd || selectedCwdIsChat || isCloudWorkspaceHint(selectedCwd)) {
      setWorktreeState(null);
      return;
    }
    let cancelled = false;
    fetch(`/api/worktrees?cwd=${encodeURIComponent(selectedCwd)}`)
      .then((r) => r.json())
      .then((d: { projectRoot?: string; projectKey?: string; isGit?: boolean; isTopLevel?: boolean; currentWorktreePath?: string | null; worktrees?: WorktreeEntry[]; error?: string }) => {
        if (cancelled) return;
        if (d.error || !d.projectRoot) {
          setWorktreeState(null);
          return;
        }
        setWorktreeState({
          forCwd: selectedCwd,
          projectRoot: d.projectRoot,
          projectKey: d.projectKey ?? d.projectRoot,
          isGit: d.isGit ?? false,
          isTopLevel: d.isTopLevel ?? false,
          currentWorktreePath: d.currentWorktreePath ?? null,
          worktrees: d.worktrees ?? [],
        });
      })
      .catch(() => {
        if (!cancelled) setWorktreeState(null);
      });
    return () => { cancelled = true; };
  }, [selectedCwd, selectedCwdIsChat, isCloudWorkspaceHint, wtRefreshKey, refreshKey, wtPollTick]);

  // Keep the worktree/branch display honest when branches are switched outside
  // pi (terminal, IDE, another client): poll while the tab is visible and
  // refresh on window focus. `git worktree list` is a cheap local op.
  useEffect(() => {
    const bump = () => setWtPollTick((t) => t + 1);
    const onVisible = () => {
      if (document.visibilityState === "visible") bump();
    };
    const id = setInterval(onVisible, 10_000);
    window.addEventListener("focus", bump);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      window.removeEventListener("focus", bump);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // Most-recent projects, deduped by projectRoot, used to pick the default
  // cwd when no session is selected yet.
  const recentProjects = getRecentProjects(allSessions.filter((session) => !isCloudWorkspaceHint(session.cwd)));
  const newSessionDefaultCwd = isCloudWorkspaceHint(selectedCwd) ? recentProjects[0] ?? chatWorkspaceCwd : selectedCwd ?? chatWorkspaceCwd;
  // Auto-select cwd and restore session from URL on first load
  useEffect(() => {
    if (loading || skipInitialProjectSelection) return;

    if (selectedCwd === null) {
      // If restoring a session, set cwd to match that session
      if (initialSessionId && !restoredRef.current) {
        restoredRef.current = true;
        const target = allSessions.find((s) => s.id === initialSessionId);
        if (target) {
          setSelectedCwd(target.cwd);
          onSelectSession(target, true);
          return;
        }
        // Session not found — notify parent so it can show the placeholder
        onInitialRestoreDone?.();
      }
      const projects = recentProjects;
      if (projects.length > 0) setSelectedCwd(projects[0]);
      else if (chatWorkspaceCwd) setSelectedCwd(chatWorkspaceCwd);
    }
  }, [allSessions, chatWorkspaceCwd, loading, selectedCwd, initialSessionId, skipInitialProjectSelection, onSelectSession, onInitialRestoreDone, recentProjects]);

  // The worktree behind the active project's branch subtitle; falls back to
  // the main worktree while worktreeState catches up with a new selection.
  const currentWt = currentWorktree ?? null;

  const closeProjectMenu = useCallback(() => {
    setProjectMenu(null);
    setProjectMenuPos(null);
    setProjectMenuAnchor(null);
    setProjectBranchMenu(null);
    setProjectMenuView("actions");
  }, []);

  /** Loads the branch and worktree lists behind the DOM menu's branch / worktree pages. */
  const loadProjectMenuData = useCallback(async (projectRoot: string) => {
    setProjectBranchMenu({ root: projectRoot, isGit: false, branches: [], remoteBranches: [], worktrees: [], loaded: false });
    setProjectBranchLoading(true);
    try {
      const data = await fetchProjectBranchMenu(projectRoot);
      setProjectBranchMenu((prev) => prev?.root === projectRoot ? data : prev);
    } finally {
      setProjectBranchLoading(false);
    }
  }, []);

  const worktreeActions = useProjectWorktreeActions({
    onBranchesFetched: (projectRoot, lists) => {
      setProjectBranchMenu((prev) => prev?.root === projectRoot ? { ...prev, ...lists } : prev);
    },
    onWorktreeCreated: (projectRoot, path, branch) => {
      // An in-flight creation can outlive the new-session composer that opened it.
      if (projectMenu?.composer && (!projectMenu.composer.host.isConnected || projectMenu.composer.host.closest("[inert]"))) return;
      projectMenu?.composer?.close();
      closeProjectMenu();
      // Register the new worktree right away so projectFor() resolves it to
      // the main repo before the refetch lands (keeps AppShell from treating
      // the new cwd as a different project).
      setWorktreeState((prev) => prev?.projectRoot === projectRoot ? {
        ...prev,
        forCwd: path,
        currentWorktreePath: path,
        worktrees: [...prev.worktrees, { path, branch, isMain: false }],
      } : prev);
      setSelectedCwd(path);
      setWtRefreshKey((k) => k + 1);
    },
    onWorktreeRemoved: (projectRoot, path) => {
      if (currentWorktreePath === path || selectedCwd === path) setSelectedCwd(projectRoot);
      setWtRefreshKey((k) => k + 1);
      void loadProjectMenuData(projectRoot);
      void loadSessions(false);
    },
  });
  const { reset: resetWorktreeActions } = worktreeActions;

  const showProjectMenuView = useCallback((projectRoot: string, view: ProjectMenuView) => {
    resetWorktreeActions();
    setProjectMenuView(view);
    if (view !== "actions" && projectBranchMenu?.root !== projectRoot) void loadProjectMenuData(projectRoot);
    if (view === "actions") setProjectBranchMenu(null);
  }, [loadProjectMenuData, projectBranchMenu, resetWorktreeActions]);

  /**
   * Opens the DOM menu at a native popup's point, for the steps a native menu
   * cannot do: typing a branch name, confirming a removal, showing an error.
   */
  const openDomProjectMenu = useCallback((projectRoot: string, at: NativeMenuPoint, view: ProjectMenuView, loaded?: ProjectBranchMenuState) => {
    const menuWidth = 240;
    setProjectMenu({ root: projectRoot });
    setProjectMenuPos({
      top: Math.max(8, Math.min(at.y, window.innerHeight - 160)),
      left: Math.max(8, Math.min(at.x, window.innerWidth - menuWidth - 8)),
    });
    // The native popup's point stands in for the anchor, so the DOM menu that
    // takes over still flips above when the space below runs out.
    setProjectMenuAnchor({ top: at.y, bottom: at.y, right: at.x });
    setProjectMenuView(view);
    setProjectRevealError(null);
    if (loaded?.root === projectRoot) setProjectBranchMenu(loaded);
    else void loadProjectMenuData(projectRoot);
  }, [loadProjectMenuData]);

  // Reuse the sidebar's Git actions, but let the composer own placement and dismissal.
  useImperativeHandle(openComposerBranchesRef, () => (page, cwd) => {
    const project = projectFor(cwd);
    if (!project || project.kind !== "project") return undefined;
    resetWorktreeActions();
    setProjectMenu({ root: project.root, composer: page });
    setProjectMenuPos(null);
    setProjectMenuAnchor(null);
    setProjectMenuView(page.view);
    void loadProjectMenuData(project.root);
    return () => setProjectMenu((current) => current?.composer === page ? null : current);
  }, [loadProjectMenuData, projectFor, resetWorktreeActions]);

  const handleSwitchProjectBranch = useCallback(async (projectRoot: string, branch: string, loaded?: ProjectBranchMenuState, at?: NativeMenuPoint) => {
    if (wtSwitchingBranch) return;
    const branchData = loaded ?? (projectBranchMenu?.root === projectRoot ? projectBranchMenu : null);
    const checkout = branchData ? currentCheckout(branchData.worktrees, selectedCwd) ?? null : null;
    const holder = branchData?.worktrees.find((w) => w.branch === branch && w.path !== checkout?.path);
    const composer = projectMenu?.composer;
    if (holder) {
      composer?.close();
      setSelectedCwd(holder.path);
      closeProjectMenu();
      return;
    }
    if (checkout?.branch === branch) {
      composer?.close();
      setSelectedCwd(checkout.path);
      closeProjectMenu();
      return;
    }

    const cwd = checkout?.path ?? projectRoot;
    setWtSwitchingBranch(branch);
    worktreeActions.setError(null);
    let failure: string | null = null;
    try {
      const res = await fetch("/api/worktrees", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, branch }),
      });
      const data = await res.json().catch(() => ({})) as { branch?: string; error?: string };
      if (!res.ok || data.error || !data.branch) {
        failure = data.error ?? `HTTP ${res.status}`;
      } else {
        setWtRefreshKey((k) => k + 1);
        if (composer && !composer.host.isConnected) return;
        composer?.close();
        setSelectedCwd(cwd);
        closeProjectMenu();
        void loadSessions(false);
      }
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    } finally {
      setWtSwitchingBranch(null);
    }
    if (failure) {
      // A native popup has already closed, so show git's answer in the DOM menu.
      if (at) openDomProjectMenu(projectRoot, at, "branches", branchData ?? undefined);
      worktreeActions.setError(failure);
    }
  }, [closeProjectMenu, loadSessions, openDomProjectMenu, projectBranchMenu, projectMenu, selectedCwd, worktreeActions, wtSwitchingBranch]);

  // Clicking a session moves the effective cwd to that session's worktree.
  // Done on the click path (not via the selectedCwd prop sync) so it also
  // works when the prop value won't change — e.g. re-clicking the already
  // open session after manually switching worktrees.
  const handleSelectSessionFromList = useCallback((s: SessionInfo, entryId?: string, blockIndex?: number) => {
    setAllSessions((current) => current.some((session) => session.id === s.id) ? current : [s, ...current]);
    if (s.cwd) setSelectedCwd(s.cwd);
    onSelectSession(s, false, entryId, blockIndex);
  }, [onSelectSession]);

  const continueChatInProject = useCallback(async (chat: SessionInfo, cwd: string) => {
    setContinueChat(null);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(chat.id)}/continue-in-project`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd }),
      });
      const data = await res.json().catch(() => ({})) as { sessionId?: string; path?: string | null; cwd?: string; chatFolder?: string | null; error?: string };
      if (!res.ok || !data.sessionId) throw new Error(data.error ?? `HTTP ${res.status}`);
      // The project session starts without the files the chat made; say where they are.
      if (data.chatFolder) appNotify.info({ message: t("sidebar.continueInProjectFolderNote", { path: data.chatFolder }) });
      const now = new Date().toISOString();
      activateProject(cwd);
      handleSelectSessionFromList({
        ...chat,
        id: data.sessionId,
        path: data.path ?? "",
        cwd: data.cwd ?? cwd,
        workspaceKind: "project",
        projectRoot: projectRootFor(cwd) ?? cwd,
        created: now,
        modified: now,
        parentSessionId: chat.id,
      });
      void loadSessions(false, true);
    } catch (e) {
      appNotify.error({ message: t("sidebar.continueInProjectFailed", { error: e instanceof Error ? e.message : String(e) }) });
    }
  }, [activateProject, handleSelectSessionFromList, loadSessions, projectRootFor, t]);

  const emptyProjectIntent = useRef(0);
  useLayoutEffect(() => () => { emptyProjectIntent.current++; }, [selectedCwd]);

  const openValidatedEmptyProject = useCallback(async (cwd: string, open: (validatedCwd: string) => void) => {
    const intent = ++emptyProjectIntent.current;
    try {
      // Sidebar state is only a remembered path. Re-establish the process's
      // allow-list through the normal explicit selection endpoint, not on load.
      const validated = await validateProjectDirectory(cwd);
      if (emptyProjectIntent.current !== intent) return;
      if (!validated.projectKey) throw new Error(t("workspace.selectProject"));
      open(validated.cwd);
    } catch (error) {
      if (emptyProjectIntent.current !== intent) return;
      appNotify.error({ message: error instanceof Error ? error.message : String(error) });
    }
  }, [t]);

  const handleNewSession = useCallback((cwdOverride?: string, workspaceKindOverride?: SessionWorkspaceKind) => {
    const cwd = cwdOverride ?? newSessionDefaultCwd;
    if (!cwd || isCloudWorkspaceHint(cwd)) return;
    const workspaceKind = workspaceKindOverride ?? (isChatCwd(cwd) ? "chat" : "project");
    // An archived project's sessions stay readable, but a new one needs the
    // project restored to the list first (its row menu, or "Add project").
    const projectRoot = projectRootFor(cwd) ?? cwd;
    if (workspaceKind === "project") {
      if (archivedProjectRoots.has(projectRoot)) {
        appNotify.info({ message: t("sidebar.projectArchivedNewSession", { name: getProjectDisplayName(projectRoot, [projectRoot]) }) });
        return;
      }
    }
    const startDraft = (validatedCwd: string) => {
      if (validatedCwd !== selectedCwd) setSelectedCwd(validatedCwd);
      // Pi will be spawned lazily when the user sends the first message.
      const tempId = typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
      onNewSession?.(tempId, validatedCwd, workspaceKind);
    };
    const identity = projectUiIdentity(projectRoot);
    if (workspaceKind === "project" && Object.values(sessionUi.state.projects).some(
      entry => entry.addedAt !== undefined && projectUiIdentity(entry.root) === identity,
    ) && !allSessions.some(session => projectUiIdentity(session.projectRoot ?? session.cwd) === identity)) {
      void openValidatedEmptyProject(cwd, startDraft);
      return;
    }
    emptyProjectIntent.current++;
    startDraft(cwd);
  }, [selectedCwd, newSessionDefaultCwd, archivedProjectRoots, onNewSession, projectRootFor, isChatCwd, isCloudWorkspaceHint, t, sessionUi.state.projects, allSessions, openValidatedEmptyProject]);

  const activateAddedProject = useCallback((cwd: string, validated?: ValidatedProjectDirectory) => {
    // A local folder explicitly chosen from a remote draft takes over even
    // when the sidebar's remembered cwd already equals the chosen folder.
    if (initialRemoteTarget && !isCloudWorkspaceHint(cwd)) {
      const id = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `local-${Date.now()}`;
      onNewSession?.(id, cwd, "project");
    }
    if (!validated?.projectRoot || !validated.projectKey) {
      activateProject(cwd);
      return;
    }
    const { projectKey, projectRoot: root } = validated;
    restoreProjectRoot(root);
    setSelectedCwd(cwd);
    // A new project has no sessions to match an active filter.
    setSessionQuery("");
    setContentSearch(false);
    writeProjectsSectionCollapsed(false);
    if (!Object.values(sessionUi.state.projects).some(entry => (
      entry.addedAt !== undefined && projectUiIdentity(entry.root) === projectUiIdentity(root)
    ))) {
      applySessionUiChange({ action: "add-project", projectKey, root });
    }
  }, [activateProject, applySessionUiChange, initialRemoteTarget, isCloudWorkspaceHint, onNewSession, sessionUi.state.projects]);

  const handleAddProject = useCallback(async () => {
    if (!isTauriDesktop()) {
      setProjectPickerOpen(true);
      return;
    }

    try {
      const validated = await selectValidatedProjectDirectoryNative(isCloudWorkspaceHint(selectedCwd) ? null : selectedCwd, homeDir);
      if (validated) activateAddedProject(validated.cwd, validated);
    } catch (error) {
      console.error("Failed to select project folder:", error);
    }
  }, [selectedCwd, homeDir, activateAddedProject, isCloudWorkspaceHint]);

  const toggleAddProject = (button: HTMLButtonElement) => {
    if (!onNewRemoteSession) { void handleAddProject(); return; }
    button.focus({ preventScroll: true });
    setAddProjectButton((current) => current === button ? null : button);
  };

  const archiveProject = useCallback((projectRoot: string) => {
    archiveProjectRoot(projectRoot);
    closeProjectMenu();
    // The selection must not stay on an archived project, or the next "New
    // session" would land there. Move to the most recent project still listed.
    if (selectedCwd && !isChatCwd(selectedCwd) && (projectRootFor(selectedCwd) ?? selectedCwd) === projectRoot) {
      const next = recentProjects.find((root) => root !== projectRoot && !archivedProjectRoots.has(root));
      setSelectedCwd(next ?? chatWorkspaceCwd ?? null);
    }
  }, [archivedProjectRoots, chatWorkspaceCwd, closeProjectMenu, isChatCwd, projectRootFor, recentProjects, selectedCwd]);

  // S6: a project's top-level sessions (subagent runs go with their parent), split
  // into those a delete may remove and those running now, which it keeps.
  const projectSessionsToDelete = useCallback((projectRoot: string): { ids: string[]; kept: number } => {
    const ids: string[] = [];
    let kept = 0;
    for (const session of allSessions) {
      if (isWorkerRow(session)) continue;
      if (session.transient || session.relation?.kind === "subagent" || session.relation?.kind === "scheduled") continue;
      if (session.workspaceKind === "chat" || isChatCwd(session.cwd)) continue;
      if ((session.projectRoot || session.cwd) !== projectRoot) continue;
      if (runningSessionIds.has(session.id)) kept += 1;
      else ids.push(session.id);
    }
    return { ids, kept };
  }, [allSessions, isChatCwd, runningSessionIds]);

  const requestProjectSessionsDelete = useCallback((projectRoot: string) => {
    const { ids, kept } = projectSessionsToDelete(projectRoot);
    if (ids.length === 0) return;
    setProjectSessionsDeleteError(null);
    setProjectSessionsDelete({ root: projectRoot, name: getProjectDisplayNames([projectRoot]).get(projectRoot) ?? projectRoot, ids, kept });
  }, [projectSessionsToDelete]);

  const performProjectSessionsDelete = useCallback(async () => {
    const target = projectSessionsDelete;
    if (!target) return;
    setProjectSessionsDeleting(true);
    setProjectSessionsDeleteError(null);
    let failure: string | null = null;
    // One at a time: each delete rewrites the session index the next one reads.
    for (const id of target.ids) {
      try {
        const res = await fetch(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
        if (!res.ok && res.status !== 404) {
          const d = await res.json().catch(() => ({})) as { error?: string };
          throw new Error(d.error ?? `HTTP ${res.status}`);
        }
        onSessionDeleted?.(id);
      } catch (e) {
        failure = t("sidebar.deleteFailed", { error: e instanceof Error ? e.message : String(e) });
        break;
      }
    }
    setProjectSessionsDeleting(false);
    void loadSessions();
    if (failure) setProjectSessionsDeleteError(failure);
    else setProjectSessionsDelete(null);
  }, [loadSessions, onSessionDeleted, projectSessionsDelete, t]);

  // S4: Fork copies a session's current branch into a new session beside it
  // (POST /api/sessions/[id]/fork) and opens the copy; the source is untouched.
  // One request per source at a time.
  const forkingIdsRef = useRef(new Set<string>());
  const forkSession = useCallback(async (source: SessionInfo) => {
    if (source.transient || isWorkerRow(source) || isCloudProjectHint(source.cwd) || forkingIdsRef.current.has(source.id)) return;
    forkingIdsRef.current.add(source.id);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(source.id)}/fork`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await res.json().catch(() => ({})) as { session?: SessionInfo; code?: string; error?: string };
      if (!res.ok || !data.session) {
        const { key, params } = forkFailureMessage(data.code, data.error ?? `HTTP ${res.status}`);
        appNotify.error({ message: t(key, params) });
        return;
      }
      const forked = data.session;
      handleSelectSessionFromList(forked);
      appNotify.success({ message: t("sidebar.forkedToast", { title: forked.name || forked.firstMessage || forked.id }) });
      void loadSessions();
    } catch (error) {
      appNotify.error({ message: t("sidebar.forkFailed", { error: error instanceof Error ? error.message : String(error) }) });
    } finally {
      forkingIdsRef.current.delete(source.id);
    }
  }, [handleSelectSessionFromList, loadSessions, t]);

  const restoreProject = useCallback((projectRoot: string) => {
    restoreProjectRoot(projectRoot);
    closeProjectMenu();
    setExpandedArchivedProjects((prev) => {
      if (!prev.has(projectRoot)) return prev;
      const next = new Set(prev);
      next.delete(projectRoot);
      return next;
    });
  }, [closeProjectMenu]);

  // Desktop shell: native popup versions of the project menu and its branch
  // and worktree lists. `projectMenu` stays set while one is up (it keeps the
  // row's "…" visible) but `projectMenuPos` stays null, so the DOM menu never
  // renders — until a step needs it (openDomProjectMenu).
  const { setError: setWorktreeError, requestRemove: requestWorktreeRemoval } = worktreeActions;
  const showNativeBranchMenu = useCallback(function showBranches(projectRoot: string, at: NativeMenuPoint): Promise<void> {
    return showNativeProjectBranchMenu({
      projectRoot,
      at,
      selectedCwd,
      switchingBranch: wtSwitchingBranch,
      t,
      onSwitch: (root, branch, loaded) => void handleSwitchProjectBranch(root, branch, loaded, at),
      onFetch: (root) => void (async () => {
        try {
          await fetchRemoteBranches(root);
          await showBranches(root, at);
        } catch (e) {
          openDomProjectMenu(root, at, "branches");
          setWorktreeError(e instanceof Error ? e.message : String(e));
        }
      })(),
    });
  }, [handleSwitchProjectBranch, openDomProjectMenu, selectedCwd, setWorktreeError, t, wtSwitchingBranch]);

  const showNativeWorktreeMenu = useCallback((projectRoot: string, at: NativeMenuPoint) => showNativeProjectWorktreeMenu({
    projectRoot,
    at,
    selectedCwd,
    t,
    onSelect: (path) => setSelectedCwd(path),
    onNew: (root, point, loaded) => {
      resetWorktreeActions();
      openDomProjectMenu(root, point, "new-worktree", loaded);
    },
    onRemove: (root, path, point, loaded) => {
      resetWorktreeActions();
      openDomProjectMenu(root, point, "worktrees", loaded);
      requestWorktreeRemoval(path);
    },
  }), [openDomProjectMenu, requestWorktreeRemoval, resetWorktreeActions, selectedCwd, t]);

  const showNativeProjectMenu = useCallback(async (projectRoot: string, at: NativeMenuPoint, archived = false): Promise<boolean> => {
    setProjectMenu({ root: projectRoot, archived });
    setProjectMenuPos(null);
    setProjectBranchMenu(null);
    setProjectRevealError(null);
    const shown = await showNativeMenu(archived ? [
      { label: t("sidebar.restoreProject"), onSelect: () => restoreProject(projectRoot) },
      { label: revealProjectLabel, onSelect: () => void revealProjectInFileManager(projectRoot) },
    ] : [
      { label: `${t("sidebar.switchBranch")}…`, onSelect: () => void showNativeBranchMenu(projectRoot, at) },
      { label: t("sidebar.worktrees"), onSelect: () => void showNativeWorktreeMenu(projectRoot, at) },
      ...(onOpenTerminal
        ? [{ label: t("sidebar.openTerminalHere"), onSelect: () => onOpenTerminal(projectRoot) }]
        : []),
      { label: revealProjectLabel, onSelect: () => void revealProjectInFileManager(projectRoot) },
      { kind: "separator" as const },
      { label: t(pinnedProjects.has(projectUiIdentity(projectRoot)) ? "sidebar.unpinProject" : "sidebar.pinProject"), onSelect: () => toggleProjectPin(projectRoot) },
      { label: t("sidebar.archiveProject"), onSelect: () => archiveProject(projectRoot) },
      ...(projectSessionsToDelete(projectRoot).ids.length > 0
        ? [{ label: t("sidebar.deleteProjectSessions", { count: projectSessionsToDelete(projectRoot).ids.length }), onSelect: () => requestProjectSessionsDelete(projectRoot) }]
        : []),
    ], at);
    setProjectMenu((current) => (current?.root === projectRoot ? null : current));
    return shown;
  }, [archiveProject, onOpenTerminal, pinnedProjects, projectSessionsToDelete, toggleProjectPin, requestProjectSessionsDelete, restoreProject, revealProjectInFileManager, revealProjectLabel, showNativeBranchMenu, showNativeWorktreeMenu, t]);

  /** "…" opens the menu under the button; a right-click opens it at the cursor. */
  const openProjectMenu = useCallback((e: React.MouseEvent<HTMLElement>, projectRoot: string, archived = false) => {
    hideProjectPathHint();
    const atCursor = e.type === "contextmenu";
    if (atCursor) e.preventDefault();
    e.stopPropagation();
    resetWorktreeActions();
    if (canUseNativeMenu()) {
      void showNativeProjectMenu(projectRoot, atCursor ? { x: e.clientX, y: e.clientY } : menuPointBelow(e.currentTarget), archived);
      return;
    }
    if (projectMenu?.root === projectRoot && !atCursor) {
      closeProjectMenu();
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const menuWidth = 168;
    const anchor = atCursor
      ? { top: e.clientY, bottom: e.clientY, right: e.clientX + menuWidth }
      : { top: rect.top, bottom: rect.bottom, right: rect.right };
    const left = Math.max(8, Math.min(anchor.right - menuWidth, window.innerWidth - menuWidth - 8));
    setProjectMenu({ root: projectRoot, archived });
    setProjectMenuPos({ top: anchor.bottom + 4, left });
    // The menu measures its own height and flips above the row when the space
    // below is too small, so the last items stay reachable.
    setProjectMenuAnchor(anchor);
    setProjectBranchMenu(null);
    setProjectMenuView("actions");
    setProjectRevealError(null);
  }, [closeProjectMenu, hideProjectPathHint, projectMenu, resetWorktreeActions, showNativeProjectMenu]);

  // Phase A: project tree — groups sessions by project root. Sorting is
  const trimmedSessionQuery = sessionQuery.trim().toLowerCase();
  // Runs of scheduled tasks live under Scheduled, not in the project tree: an
  // hourly task would otherwise bury the sessions the user started themselves.
  const treeSessions = allSessions.filter((session) => session.relation?.kind !== "scheduled");
  if (transientWorker && !allSessions.some((session) => session.id === transientWorker.id)) {
    treeSessions.unshift(transientWorker);
  }
  const filteredSessions = trimmedSessionQuery
    ? treeSessions.filter((session) =>
        (session.name ?? "").toLowerCase().includes(trimmedSessionQuery)
        || session.firstMessage.toLowerCase().includes(trimmedSessionQuery))
    : treeSessions;
  const chatSessions = filteredSessions
    .filter((session) => session.workspaceKind === "chat" || isChatCwd(session.cwd))
    .sort((a, b) => b.modified.localeCompare(a.modified));
  const projectSessions = filteredSessions.filter(
    (session) => session.workspaceKind !== "chat" && !isChatCwd(session.cwd),
  );
  const remoteGroupKey = (session: SessionInfo) => session.worker && !isScratchRepo(session.worker.repo)
    ? remoteWorkspaceKey(session.worker)
    : isWorkerRow(session) ? session.cwd : session.projectRoot || session.cwd;
  const allChatFamilies = listSessionFamilies(chatSessions);
  // Pinned first, then by recency. Archived chats leave the list unless a search is looking for them.
  const orderedChatFamilies = orderChatFamilies(allChatFamilies, pinnedChats);
  const chatFamilies = trimmedSessionQuery
    ? orderedChatFamilies
    : orderedChatFamilies.filter((family) => !archivedChats.has(family.root.id));
  const archivedChatFamilies = trimmedSessionQuery
    ? []
    : orderedChatFamilies.filter((family) => archivedChats.has(family.root.id));
  const sessionFamilies = listSessionFamilies(projectSessions);
  const sessionsById = useMemo(() => new Map(allSessions.map((session) => [session.id, session])), [allSessions]);
  const savedRemoteProjects = useMemo(() => new Map(remoteWorkspaces.map((item) => [remoteWorkspaceKey(item), item])), [remoteWorkspaces]);
  const allProjects = groupByProject(projectSessions.map((session) => isWorkerRow(session)
    ? { ...session, projectRoot: remoteGroupKey(session) } : session), {
    runningIds: runningSessionIds,
    unreadIds: unreadSessionIds,
    savedProjects: trimmedSessionQuery ? undefined : {
      ...sessionUi.state.projects,
      ...Object.fromEntries(remoteWorkspaces.map((item, index) => {
        const root = remoteWorkspaceKey(item);
        return [root, { root, addedAt: remoteWorkspaces.length - index }];
      })),
    },
  });
  // Group under a UI identity, but pass the actual session and its real cwd to
  // every session action (including selection, history, and running checks).
  const projectSessionsById = new Map(projectSessions.map((session) => [session.id, session]));
  for (const group of allProjects) group.sessions = group.sessions.map((session) => projectSessionsById.get(session.id) ?? session);
  const order = new Map(sessionUi.state.projectOrder?.map((key, index) => [key, index]));
  const savedKeysByRoot = new Map(Object.entries(sessionUi.state.projects).map(([key, { root }]) => [root, key]));
  const orderKey = (group: (typeof allProjects)[number]) => group.sessions.some(isWorkerRow) || savedRemoteProjects.has(group.projectRoot)
    ? group.projectRoot
    : group.sessions.find((session) => session.projectKey)?.projectKey ?? savedKeysByRoot.get(group.projectRoot) ?? group.projectRoot;
  allProjects.sort((a, b) => (order.get(orderKey(a)) ?? -1) - (order.get(orderKey(b)) ?? -1));
  const activeProjects = pinnedFirst(
    allProjects.filter((group) => !archivedProjectRoots.has(group.projectRoot)),
    (group) => pinnedProjects.has(projectUiIdentity(group.projectRoot)),
  );
  const moveProject = (root: string, anchor: string, position: ProjectMovePosition) => {
    const group = activeProjects.find((item) => item.projectRoot === root);
    const target = activeProjects.find((item) => item.projectRoot === anchor);
    const pinned = pinnedProjects.has(projectUiIdentity(root));
    if (!group || !target || root === anchor || pinned !== pinnedProjects.has(projectUiIdentity(anchor))) return;
    const projectKey = orderKey(group), anchorKey = orderKey(target);
    const add = activeProjects.filter((item) => pinnedProjects.has(projectUiIdentity(item.projectRoot)) === pinned)
      .map(orderKey).filter((key) => !order.has(key)).slice(-MAX_SESSION_UI_IDS_PER_REQUEST);
    void applySessionUiChange({ action: "move-project", projectKey, anchorKey, position, add });
  };
  const projectDrag = useProjectRowDrag(moveProject);
  const activeProjectRoots = activeProjects.map((group) => group.projectRoot);
  const projectDisplayNames = getProjectDisplayNames(activeProjectRoots);
  for (const group of activeProjects) {
    const saved = savedRemoteProjects.get(group.projectRoot);
    const worker = group.sessions[0]?.worker;
    if (saved) projectDisplayNames.set(group.projectRoot, saved.name);
    else if (worker) projectDisplayNames.set(group.projectRoot, `${isScratchRepo(worker.repo) ? t("chat.locationNoProject")
      : isWorkspaceRepo(worker.repo) ? t("workspace.project") : worker.repo} · ${worker.serverName}`);
  }
  // A search looks inside the archive too, and unfolds it to show the matches.
  const archivedProjects = allProjects.filter((group) => archivedProjectRoots.has(group.projectRoot));
  const archivedDisplayNames = getProjectDisplayNames(archivedProjects.map((group) => group.projectRoot));
  const archiveShown = archiveExpanded || Boolean(trimmedSessionQuery);
  const canCollapseAllProjects = activeProjects.some((group) => !collapsedProjects.has(group.projectRoot));
  const canExpandAllProjects = activeProjects.some((group) => collapsedProjects.has(group.projectRoot));
  const timelineFamilies = projectViewMode === "timeline"
    ? sessionFamilies.filter((family) => (trimmedSessionQuery || !archivedSessions.has(family.root.id)) && (
        !archivedProjectRoots.has(family.root.projectRoot ?? family.root.cwd)
      )).sort((a, b) => b.root.modified.localeCompare(a.root.modified))
    : [];
  const timelineRootNodes = new Map<string, SessionTreeNode>();
  for (const family of timelineFamilies) {
    const [rootNode] = buildSessionTree([family.root, ...family.subagents]);
    if (rootNode) timelineRootNodes.set(family.root.id, rootNode);
  }
  useEffect(() => {
    const projectRoots = activeProjects.filter((group) => !savedRemoteProjects.has(group.projectRoot)
      && !group.sessions.some(isWorkerRow) && !isCloudWorkspaceHint(group.projectRoot)).map((group) => group.projectRoot);
    onProjectsChange?.(projectRoots);
  }, [activeProjects, isCloudWorkspaceHint, onProjectsChange, savedRemoteProjects]);
  // Sessions of every worktree in the selected project are shown together
  const selectedProjectObject = projectFor(selectedCwd);
  const selectedProjectRoot = selectedProjectObject?.kind === "project"
    ? selectedProjectObject.root
    : null;
  // A search always lists every match, folded or not.
  const chatsFolded = !trimmedSessionQuery && chatsCollapsed;
  // Search reveals both active and archived matches without overwriting folds.
  const projectsSectionFolded = !trimmedSessionQuery && projectsSectionCollapsed;
  let visibleChatFamilies = trimmedSessionQuery
    ? chatFamilies
    : chatFamilies.slice(0, MAX_VISIBLE_CHAT_SESSIONS * (chatSessionPages + 1));
  if (!trimmedSessionQuery && selectedSessionId) {
    const selectedFamily = chatFamilies.find((family) => (
      family.root.id === selectedSessionId
      || family.subagents.some((session) => session.id === selectedSessionId)
    ));
    if (selectedFamily && !visibleChatFamilies.includes(selectedFamily)) {
      visibleChatFamilies = [...visibleChatFamilies.slice(0, -1), selectedFamily];
    }
  }
  const hiddenChatFamilyCount = chatFamilies.length - visibleChatFamilies.length;
  const chatRunningCount = chatFamilies.filter((family) => (
    [family.root, ...family.subagents].some((session) => runningSessionIds.has(session.id))
  )).length;
  const chatUnreadCount = chatFamilies.filter((family) => (
    [family.root, ...family.subagents].some((session) => unreadSessionIds.has(session.id))
  )).length;
  const setChatsFolded = (folded: boolean) => {
    writeChatsCollapsed(folded);
    if (folded) setChatSessionPages(0);
  };

  const renderChatFamily = (family: (typeof chatFamilies)[number]) => {
    const [node] = buildSessionTree([family.root, ...family.subagents]);
    if (!node) return null;
    const id = family.root.id;
    return (
      <SessionFamilyItem
        sessionsById={sessionsById}
        node={node}
        familySessions={[family.root, ...family.subagents]}
        selectedSessionId={selectedSessionId}
        runningSessionIds={runningSessionIds}
        unreadSessionIds={unreadSessionIds}
        onSelectSession={handleSelectSessionFromList}
        onRenamed={loadSessions}
        onContinueInProject={setContinueChat}
        chatActions={{
          pinned: pinnedChats.has(id),
          archived: archivedChats.has(id),
          onTogglePin: () => toggleSessionPin(id),
          onToggleArchive: () => toggleSessionArchive(id),
        }}
        onSessionDeleted={(deletedId) => {
          onSessionDeleted?.(deletedId);
          loadSessions();
        }}
      />
    );
  };

  const sessionArchiveActions = (id: string): SessionArchiveActions => ({
    archived: archivedSessions.has(id),
    onToggleArchive: () => toggleSessionArchive(id),
    pinned: pinnedSessions.has(id),
    onTogglePin: () => toggleSessionPin(id),
  });

  const renderProjectGroup = (group: ReturnType<typeof groupByProject>[number], archived = false) => {
    const project: ProjectWorker | undefined = group.sessions[0]?.worker;
    const saved = savedRemoteProjects.get(group.projectRoot);
    const workerGroup = Boolean(saved) || group.sessions.some(isWorkerRow);
    const cloudGroup = workerGroup || isCloudWorkspaceHint(group.projectRoot);
    const remote = saved ?? (project && !isScratchRepo(project.repo) ? project : undefined);
    const openRemote = remote && onNewRemoteSession && (saved || project?.projectsCapable) ? () => {
      const server = remoteCatalog?.servers.find((item) => item.id === remote.serverId)
        ?? { id: remote.serverId, name: project?.serverName ?? saved?.name ?? remote.serverId, sshHost: "", enabled: false };
      onNewRemoteSession({ server, repo: remote.repo, branch: "" });
    } : undefined;
    // Archived projects open folded and unfold only for this visit.
    const isCollapsed = !trimmedSessionQuery && (archived
      ? !expandedArchivedProjects.has(group.projectRoot)
      : collapsedProjects.has(group.projectRoot));
    const selectedRoot = projectRootFor(selectedCwd);
    const isActive = initialRemoteTarget
      ? cloudGroup && group.projectRoot === remoteWorkspaceKey({ serverId: initialRemoteTarget.server.id, repo: initialRemoteTarget.repo })
      : cloudGroup ? group.sessions.some((session) => session.id === selectedSessionId)
        : selectedRoot !== null && projectUiIdentity(group.projectRoot) === projectUiIdentity(selectedRoot);
    const runningCount = group.runningIds.size;
    const unreadCount = group.unreadIds.size;
    const fullGroupTree = buildSessionTree(group.sessions);
    const archivedGroupTree = trimmedSessionQuery
      ? []
      : fullGroupTree.filter((node) => archivedSessions.has(node.session.id));
    const unarchivedGroupTree = archivedGroupTree.length > 0
      ? fullGroupTree.filter((node) => !archivedSessions.has(node.session.id))
      : fullGroupTree;
    // Pinned sessions first, each part keeping its recency order (S2).
    const groupTree = pinnedFirst(unarchivedGroupTree, (node) => pinnedSessions.has(node.session.id));
    const showingArchived = projectsShowingArchived.has(group.projectRoot);
    const showingAllSessions = projectsShowingAllSessions.has(group.projectRoot);
    const containsSelection = (node: SessionTreeNode) => selectedSessionId !== null && treeContainsSession(node, selectedSessionId);
    // Keep the current family visible without displacing any of the first five roots.
    const previewTree = groupTree.filter((node, index) => index < MAX_VISIBLE_PROJECT_SESSIONS || containsSelection(node));
    const visibleGroupTree = trimmedSessionQuery || showingAllSessions ? groupTree : previewTree;
    const hiddenSessionCount = groupTree.length - previewTree.length;
    const branchSubtitle = isActive && currentWt?.branch
      ? currentWt.branch
      : group.branches.length === 1
        ? group.branches[0]
        : group.branches.length > 1
          ? `${group.branches[0]} +${group.branches.length - 1}`
          : null;
    const toggleCollapse = () => {
      // Unfolding an archived project only shows its sessions: selecting it
      // would open a new-session composer there.
      if (archived) {
        setExpandedArchivedProjects((prev) => toggleId(prev, group.projectRoot));
        return;
      }
      setCollapsedProjects((prev) => {
        const next = new Set(prev);
        if (next.has(group.projectRoot)) next.delete(group.projectRoot);
        else next.add(group.projectRoot);
        return next;
      });
      setProjectsShowingAllSessions((prev) => (
        prev.has(group.projectRoot) ? toggleId(prev, group.projectRoot) : prev
      ));
      if (cloudGroup) return;
      if (initialRemoteTarget) {
        handleNewSession(group.projectRoot);
      } else if (group.sessions.length === 0) {
        void openValidatedEmptyProject(group.projectRoot, setSelectedCwd);
      } else {
        emptyProjectIntent.current++;
        if (!isActive) setSelectedCwd(group.projectRoot);
      }
    };

    const isMenuOpen = projectMenu?.root === group.projectRoot;
    const displayName = (archived ? archivedDisplayNames : projectDisplayNames).get(group.projectRoot) ?? group.displayName;
    const rowTitle = branchSubtitle ? `${group.projectRoot} · ${branchSubtitle}` : group.projectRoot;
    const serverName = project?.serverName ?? remoteCatalog?.servers.find((server) => server.id === saved?.serverId)?.name;
    const accessibleRowTitle = cloudGroup ? [serverName, branchSubtitle].filter(Boolean).join(" · ") : rowTitle;

    return (
      <div key={group.projectRoot} data-worker={workerGroup || undefined} className={`sidebar-project-tree-group${isCollapsed ? " is-collapsed" : ""}${isActive ? " is-active" : ""}${archived ? " is-archived" : ""}`}>
        <div
          className={`sidebar-project-tree-row${isMenuOpen ? " is-menu-open" : ""}`}
          {...(!archived && !trimmedSessionQuery ? projectDrag(group.projectRoot, pinnedProjects.has(projectUiIdentity(group.projectRoot))) : undefined)}
          onContextMenuCapture={(event) => {
            if (!event.currentTarget.dataset.projectDragging) return;
            event.preventDefault();
            event.stopPropagation();
          }}
          onContextMenu={cloudGroup ? undefined : (e) => openProjectMenu(e, group.projectRoot, archived)}
        >
          <button
            type="button"
            className="sidebar-project-tree-row-main"
            data-sidebar-tree-row
            tabIndex={0}
            role="treeitem"
            aria-selected={isActive}
            onClick={toggleCollapse}
            aria-expanded={!isCollapsed}
            aria-label={accessibleRowTitle ? `${displayName} · ${accessibleRowTitle}` : displayName}
            onMouseEnter={(e) => scheduleProjectPathHint(e.currentTarget, cloudGroup ? accessibleRowTitle || displayName : group.projectRoot)}
            onMouseLeave={hideProjectPathHint}
            onClickCapture={hideProjectPathHint}
            onKeyDown={(e) => handleSidebarTreeKeyDown(e, {
              activate: toggleCollapse,
              expand: () => {
                if (isCollapsed) toggleCollapse();
              },
              collapse: () => {
                if (!isCollapsed) toggleCollapse();
              },
            })}
          >
            <span className="sidebar-project-tree-folder" aria-hidden="true">
              {cloudGroup ? <AtelierIcon kind="cloud" size={16} /> : <AtelierIcon kind="folder" size={16} open={!isCollapsed} active={isActive} />}
            </span>
            <span className="sidebar-project-tree-name">
              {displayName}
            </span>
            {isCollapsed && (
              <span className="sidebar-project-tree-meta">
                {runningCount > 0 && (
                  <span className="sidebar-project-tree-chip is-running" title={t("sidebar.runningCount", { count: runningCount })}>
                    {runningCount}
                  </span>
                )}
                {unreadCount > 0 && (
                  <span className="sidebar-project-tree-chip is-unread" title={t("sidebar.unreadCount", { count: unreadCount })}>
                    {unreadCount}
                  </span>
                )}
              </span>
            )}
          </button>
          {/* Hover-only overlay at the row's trailing edge: it covers the tail of a
              long name instead of reserving width the rest of the time. */}
          {!archived && openRemote && <div className="sidebar-project-tree-row-actions" data-no-drag>
            <button type="button" className="sidebar-project-tree-action" onClick={openRemote}
              aria-label={t("projects.new", { repo: displayName })} title={t("projects.new", { repo: displayName })}>
              <AtelierIcon kind="plus" size={14} />
            </button>
          </div>}
          {!cloudGroup && <div className="sidebar-project-tree-row-actions" data-no-drag>
            {/* No new session in an archived project until it is restored. */}
            {!archived && (
            <button
              type="button"
              className="sidebar-project-tree-action"
              onClick={() => handleNewSession(group.projectRoot)}
              title={t("sidebar.newSessionTitle", { path: group.projectRoot })}
              aria-label={t("sidebar.newSessionTitle", { path: group.projectRoot })}
            >
              <AtelierIcon kind="plus" size={14} />
            </button>
            )}
              <button
              type="button"
              className="sidebar-project-tree-action sidebar-project-tree-more"
              onClick={(e) => openProjectMenu(e, group.projectRoot, archived)}
              title={t("sidebar.moreActions")}
              aria-label={t("sidebar.moreActions")}
                aria-haspopup="menu"
              aria-expanded={isMenuOpen}
            >
              <AtelierIcon kind="more" size={14} />
            </button>
          </div>}
        </div>
        {!isCollapsed && (
          <div className="sidebar-project-tree-children">
            {visibleGroupTree.map((node) => {
              const nodeFamily = sessionFamilies.find(
                (family) => family.root.id === node.session.id,
              );
              return (
              <SessionFamilyItem
                sessionsById={sessionsById}
                key={node.session.id}
                node={node}
                familySessions={nodeFamily ? [nodeFamily.root, ...nodeFamily.subagents] : undefined}
                showMatchingDescendants={Boolean(trimmedSessionQuery)}
                selectedSessionId={selectedSessionId}
                runningSessionIds={runningSessionIds}
                unreadSessionIds={unreadSessionIds}
                onSelectSession={handleSelectSessionFromList}
                onRenamed={loadSessions}
                archiveActions={sessionArchiveActions(node.session.id)}
                onFork={forkSession}
                onSessionDeleted={(id) => {
                  onSessionDeleted?.(id);
                  loadSessions();
                }}
              />
              );
            })}
            {!trimmedSessionQuery && hiddenSessionCount > 0 && (
              <button
                type="button"
                className="sidebar-project-tree-show-more"
                aria-expanded={showingAllSessions}
                onClick={(event) => {
                  setProjectsShowingAllSessions((prev) => toggleId(prev, group.projectRoot));
                  // The same button moves with the end of the list. Keep it reachable
                  // after a collapse or when the user activates it from the keyboard.
                  if (showingAllSessions || event.detail === 0) {
                    const button = event.currentTarget;
                    requestAnimationFrame(() => button.scrollIntoView({ block: "nearest" }));
                  }
                }}
              >
                {showingAllSessions
                  ? t("sidebar.collapseProjectSessions")
                  : t("sidebar.expandProjectSessions", { count: hiddenSessionCount })}
                <AtelierIcon kind={showingAllSessions ? "up" : "down"} size={12} />
              </button>
            )}
            {archivedGroupTree.length > 0 && (
              <button
                type="button"
                className="sidebar-project-tree-show-more sidebar-chats-archived-toggle"
                aria-expanded={showingArchived}
                onClick={() => setProjectsShowingArchived((current) => toggleId(current, group.projectRoot))}
              >
                {t(showingArchived ? "sidebar.hideArchivedChats" : "sidebar.showArchivedChats", {
                  count: archivedGroupTree.length,
                })}
              </button>
            )}
            {archivedGroupTree
              .filter((node) => showingArchived || containsSelection(node))
              .map((node) => {
                const nodeFamily = sessionFamilies.find((family) => family.root.id === node.session.id);
                return (
                  <div key={node.session.id} className="sidebar-chats-archived-row">
                    <SessionFamilyItem
                      sessionsById={sessionsById}
                      node={node}
                      familySessions={nodeFamily ? [nodeFamily.root, ...nodeFamily.subagents] : undefined}
                      selectedSessionId={selectedSessionId}
                      runningSessionIds={runningSessionIds}
                      unreadSessionIds={unreadSessionIds}
                      onSelectSession={handleSelectSessionFromList}
                      onRenamed={loadSessions}
                      archiveActions={sessionArchiveActions(node.session.id)}
                      onFork={forkSession}
                      onSessionDeleted={(id) => {
                        onSessionDeleted?.(id);
                        loadSessions();
                      }}
                    />
                  </div>
                );
              })}
          </div>
        )}
      </div>
    );
  };

  const renderTimeline = () => (
    <div className="sidebar-project-timeline">
      {activeProjects.filter((group) => group.sessions.length === 0 || savedRemoteProjects.has(group.projectRoot))
        .map((group) => renderProjectGroup(group))}
      {timelineFamilies.map((family) => {
        const node = timelineRootNodes.get(family.root.id);
        const projectRoot = remoteGroupKey(family.root);
        if (!node || savedRemoteProjects.has(projectRoot)) return null;
        const projectName = projectDisplayNames.get(projectRoot)
          ?? getProjectDisplayName(projectRoot, activeProjectRoots);
        const familySessions = [family.root, ...family.subagents];
        return (
          <SessionFamilyItem
            sessionsById={sessionsById}
            key={family.root.id}
            node={node}
            familySessions={familySessions}
            showMatchingDescendants={Boolean(trimmedSessionQuery)}
            subtitle={projectName}
            archiveActions={sessionArchiveActions(family.root.id)}
            onFork={forkSession}
            selectedSessionId={selectedSessionId}
            runningSessionIds={runningSessionIds}
            unreadSessionIds={unreadSessionIds}
            onSelectSession={handleSelectSessionFromList}
            onRenamed={loadSessions}
            onSessionDeleted={(id) => {
              onSessionDeleted?.(id);
              loadSessions();
            }}
          />
        );
      })}
    </div>
  );

  const closeProjectViewMenu = () => {
    setProjectViewMenuOpen(false);
    setProjectViewMenuPos(null);
    setProjectViewMenuAnchor(null);
  };

  const changeProjectViewMode = (mode: ProjectViewMode) => {
    setProjectViewMode(mode);
    setPref(APP_PREF_KEYS.projectViewMode, mode);
    closeProjectViewMenu();
  };

  const collapseAllProjects = () => {
    setCollapsedProjects(new Set(activeProjectRoots));
    setProjectsShowingAllSessions(new Set());
    closeProjectViewMenu();
  };

  const expandAllProjects = () => {
    setCollapsedProjects(new Set());
    closeProjectViewMenu();
  };

  const closeChatsMenu = () => {
    setChatsMenuOpen(false);
    setChatsMenuPos(null);
  };

  const openChatsDomMenu = (anchor: HTMLElement) => {
    const rect = anchor.getBoundingClientRect();
    const width = 216;
    const estimatedHeight = 96;
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    const top = rect.bottom + 4 + estimatedHeight > window.innerHeight - 8
      ? Math.max(8, rect.top - estimatedHeight - 4)
      : rect.bottom + 4;
    setChatsMenuPos({ top, left });
    setChatsMenuOpen(true);
  };

  const toggleChatsMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (chatsMenuOpen && chatsMenuPos) {
      closeChatsMenu();
      return;
    }
    if (chatsMenuOpen) return;
    closeProjectViewMenu();
    const anchor = event.currentTarget;
    if (!canUseNativeMenu()) {
      openChatsDomMenu(anchor);
      return;
    }
    const entries: NativeMenuEntry[] = [
      {
        label: t("sidebar.collapseChats"),
        disabled: chatsCollapsed,
        onSelect: () => setChatsFolded(true),
      },
      {
        label: t("sidebar.expandChats"),
        disabled: !chatsCollapsed,
        onSelect: () => setChatsFolded(false),
      },
    ];
    setChatsMenuOpen(true);
    setChatsMenuPos(null);
    void showNativeMenu(entries, menuPointBelow(anchor, "right")).then((shown) => {
      if (shown) {
        setChatsMenuOpen(false);
        return;
      }
      openChatsDomMenu(anchor);
    });
  };

  const openProjectViewDomMenu = (anchor: HTMLElement) => {
    const rect = anchor.getBoundingClientRect();
    const width = 216;
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    setProjectViewMenuPos({ top: rect.bottom + 4, left });
    setProjectViewMenuAnchor({ top: rect.top, bottom: rect.bottom, right: rect.right });
    setProjectViewMenuOpen(true);
  };

  const toggleProjectViewMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (projectViewMenuOpen && projectViewMenuPos) {
      closeProjectViewMenu();
      return;
    }
    if (projectViewMenuOpen) return;
    closeChatsMenu();
    setProjectMenu(null);
    setProjectMenuPos(null);
    const anchor = event.currentTarget;
    const controlsDisabled = projectViewMode !== "grouped";
    if (!canUseNativeMenu()) {
      openProjectViewDomMenu(anchor);
      return;
    }
    const entries: NativeMenuEntry[] = [
      {
        label: t("sidebar.projectViewGrouped"),
        checked: projectViewMode === "grouped",
        onSelect: () => changeProjectViewMode("grouped"),
      },
      {
        label: t("sidebar.projectViewTimeline"),
        checked: projectViewMode === "timeline",
        onSelect: () => changeProjectViewMode("timeline"),
      },
      { kind: "separator" },
      {
        label: t("sidebar.collapseAllProjects"),
        disabled: controlsDisabled || !canCollapseAllProjects,
        onSelect: collapseAllProjects,
      },
      {
        label: t("sidebar.expandAllProjects"),
        disabled: controlsDisabled || !canExpandAllProjects,
        onSelect: expandAllProjects,
      },
    ];
    setProjectViewMenuOpen(true);
    setProjectViewMenuPos(null);
    void showNativeMenu(entries, menuPointBelow(anchor, "right")).then((shown) => {
      if (shown) {
        setProjectViewMenuOpen(false);
        return;
      }
      openProjectViewDomMenu(anchor);
    });
  };

  return (
    <div className="session-sidebar" style={{ display: "flex", flexDirection: "column", flex: "1 1 0%", minHeight: 0, height: "100%", overflow: "hidden" }}>
      {/* Header */}
      <div
        className={`session-sidebar-header${desktopPlatform === "macos" ? " session-sidebar-header--mac-inset" : ""}`}
        data-tauri-drag-region={desktopPlatform ? "deep" : undefined}
        style={{
          padding: "12px 10px 10px",
          borderBottom: "var(--hairline) solid var(--border)",
          flexShrink: 0,
        }}
      >
        <div className="sidebar-controls-row">
          <div className="sidebar-search-wrap" data-no-drag data-tauri-drag-region={desktopPlatform ? "false" : undefined}>
            <AtelierIcon kind="search" size={12} className="sidebar-search-icon" />
            <input
              type="search"
              className="sidebar-search-input"
              value={sessionQuery}
              onChange={(e) => setSessionQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  // Committing an IME candidate must not fire the search.
                  if (isImeComposing(e) || !sessionQuery.trim()) return;
                  e.preventDefault();
                  setContentSearch(true);
                  return;
                }
                // Preserve the query when Escape exits full-text mode in a native search input.
                if (e.key === "Escape" && !isImeComposing(e)) {
                  e.preventDefault();
                  e.stopPropagation();
                  if (contentSearch) setContentSearch(false);
                  else if (sessionQuery) setSessionQuery("");
                  else e.currentTarget.blur();
                }
              }}
              title={t("sidebar.searchAllHint")}
              placeholder={t("i18n.search")}
              aria-label={t("sidebar.searchSessions")}
            />
            {sessionQuery && (
              <button
                type="button"
                className="sidebar-search-clear"
                onClick={() => {
                  setSessionQuery("");
                  setContentSearch(false);
                }}
                title={t("sidebar.clearSearch")}
                aria-label={t("sidebar.clearSearch")}
              >
                <AtelierIcon kind="close" size={9} />
              </button>
            )}
          </div>
          {headerControls}
        </div>

        <button
          className="sidebar-header-row sidebar-new-row"
          onClick={() => handleNewSession()}
          disabled={!newSessionDefaultCwd}
          title={isCloudWorkspaceHint(selectedCwd)
            ? newSessionDefaultCwd && !isChatCwd(newSessionDefaultCwd)
              ? t("sidebar.newSessionTitle", { path: newSessionDefaultCwd })
              : newSessionDefaultCwd ? t("sidebar.newChatTitle") : t("sidebar.selectProject")
            : selectedCwd
              ? `${selectedCwdIsChat
                ? t("sidebar.newChatTitle")
                : t("sidebar.newSessionTitle", { path: selectedCwd })} (⌘/Ctrl+N)`
              : chatWorkspaceCwd
                ? t("sidebar.newChatTitle")
                : t("sidebar.selectProject")
          }
        >
          <span className="sidebar-new-plus" aria-hidden="true">
            <AtelierIcon kind="plus" size={12} />
          </span>
          {t("sidebar.newChat")}
        </button>

        {onOpenTasks && <TasksSidebarRow active={tasksOpen} runningCount={runningSessionIds.size} onOpen={onOpenTasks} />}
        {onOpenScheduled && <ScheduledSidebarRow active={scheduledOpen} onOpen={onOpenScheduled} />}
        {onOpenArtifacts && <ArtifactsSidebarRow active={artifactsOpen} onOpen={onOpenArtifacts} />}
      </div>
      {/* Chats sit beside Projects: the same session model and event stream,
          but a model-only workspace that never enters project grouping. */}
      <SessionSearch
        open={contentSearch}
        query={sessionQuery}
        selectedSessionId={selectedSessionId}
        onSelectSession={handleSelectSessionFromList}
      >
      <div
        ref={listScrollRef}
        className="sidebar-project-tree"
        role="tree"
        aria-label={`${t("sidebar.chats")} / ${t("sidebar.projects")}`}
        onScroll={handleListScroll}
      >
        <div className={`sidebar-project-tree-header sidebar-chats-header${chatsMenuOpen ? " is-menu-open" : ""}`}>
          <button
            type="button"
            className="sidebar-chats-title"
            data-sidebar-tree-row
            role="treeitem"
            aria-selected={false}
            aria-expanded={!chatsFolded}
            title={t(chatsFolded ? "sidebar.expandChats" : "sidebar.collapseChats")}
            onClick={() => setChatsFolded(!chatsCollapsed)}
            onKeyDown={(e) => handleSidebarTreeKeyDown(e, {
              activate: () => setChatsFolded(!chatsCollapsed),
              expand: () => setChatsFolded(false),
              collapse: () => setChatsFolded(true),
            })}
          >
            <span className="sidebar-project-tree-title">{t("sidebar.chats")}</span>
            {chatsFolded && (
              <span className="sidebar-project-tree-meta">
                {chatRunningCount > 0 && (
                  <span className="sidebar-project-tree-chip is-running" title={t("sidebar.runningCount", { count: chatRunningCount })}>
                    {chatRunningCount}
                  </span>
                )}
                {chatUnreadCount > 0 && (
                  <span className="sidebar-project-tree-chip is-unread" title={t("sidebar.unreadCount", { count: chatUnreadCount })}>
                    {chatUnreadCount}
                  </span>
                )}
              </span>
            )}
          </button>
          <div className="sidebar-project-tree-tools">
            <button
              ref={chatsMenuButtonRef}
              type="button"
              className={`sidebar-project-tree-menu${chatsMenuOpen ? " is-open" : ""}`}
              title={t("sidebar.chatsMenu")}
              aria-label={t("sidebar.chatsMenu")}
              aria-haspopup="menu"
              aria-expanded={chatsMenuOpen}
              onClick={toggleChatsMenu}
            >
              <AtelierIcon kind="more" size={14} />
            </button>
            <button
              type="button"
              className="sidebar-project-tree-add"
              onClick={() => handleNewSession(chatWorkspaceCwd ?? undefined, "chat")}
              disabled={!chatWorkspaceCwd}
              title={t("sidebar.newChatTitle")}
              aria-label={t("sidebar.newChatTitle")}
            >
              <AtelierIcon kind="plus" size={14} />
            </button>
          </div>
        </div>
        {!chatsFolded && (
        <div className="sidebar-project-tree-children sidebar-chats-list">
          {visibleChatFamilies.map((family) => (
            <Fragment key={family.root.id}>{renderChatFamily(family)}</Fragment>
          ))}
          {!loading && !error && chatFamilies.length === 0 && (
            <div className="sidebar-chats-empty">
              {trimmedSessionQuery ? t("sidebar.noMatchingSessions") : t("sidebar.noChats")}
            </div>
          )}
          {hiddenChatFamilyCount > 0 && (
            <button
              type="button"
              className="sidebar-project-tree-show-more"
              onClick={() => setChatSessionPages((pages) => pages + 1)}
            >
              {t("sidebar.showMoreSessions", {
                count: Math.min(MAX_VISIBLE_CHAT_SESSIONS, hiddenChatFamilyCount),
              })}
            </button>
          )}
          {archivedChatFamilies.length > 0 && (
            <button
              type="button"
              className="sidebar-project-tree-show-more sidebar-chats-archived-toggle"
              aria-expanded={showArchivedChats}
              onClick={() => setShowArchivedChats((open) => !open)}
            >
              {t(showArchivedChats ? "sidebar.hideArchivedChats" : "sidebar.showArchivedChats", {
                count: archivedChatFamilies.length,
              })}
            </button>
          )}
          {showArchivedChats && archivedChatFamilies.map((family) => (
            <div key={family.root.id} className="sidebar-chats-archived-row">
              {renderChatFamily(family)}
            </div>
          ))}
        </div>
        )}

        <div className={`sidebar-project-tree-header${projectViewMenuOpen ? " is-menu-open" : ""}`}>
          <button
            type="button"
            className="sidebar-chats-title"
            data-sidebar-tree-row
            role="treeitem"
            aria-selected={false}
            aria-expanded={!projectsSectionFolded}
            title={t(projectsSectionFolded ? "sidebar.expandProjectsSection" : "sidebar.collapseProjectsSection")}
            onClick={() => writeProjectsSectionCollapsed(!projectsSectionCollapsed)}
            onKeyDown={(e) => handleSidebarTreeKeyDown(e, {
              activate: () => writeProjectsSectionCollapsed(!projectsSectionCollapsed),
              expand: () => writeProjectsSectionCollapsed(false),
              collapse: () => writeProjectsSectionCollapsed(true),
            })}
          >
            <span className="sidebar-project-tree-title">{t("sidebar.projects")}</span>
            {/* Count active project groups, not sessions or archived projects. */}
          </button>
          <div className="sidebar-project-tree-tools">
            <button
              ref={projectViewMenuButtonRef}
              type="button"
              className={`sidebar-project-tree-menu${projectViewMenuOpen ? " is-open" : ""}`}
              title={t("sidebar.projectViewMenu")}
              aria-label={t("sidebar.projectViewMenu")}
              aria-haspopup="menu"
              aria-expanded={projectViewMenuOpen}
              onClick={toggleProjectViewMenu}
            >
              <AtelierIcon kind="more" size={14} />
            </button>
            <button
              type="button"
              className="sidebar-project-tree-add"
              onClick={(event) => toggleAddProject(event.currentTarget)}
              aria-haspopup={onNewRemoteSession ? "menu" : undefined}
              aria-expanded={onNewRemoteSession ? addProjectButton?.classList.contains("sidebar-project-tree-add") ?? false : undefined}
              title={t("sidebar.addProject")}
              aria-label={t("sidebar.addProject")}
            >
              <AtelierIcon kind="plus" size={14} />
            </button>
          </div>
        </div>
        {!projectsSectionFolded && (activeProjects.length === 0 && !(trimmedSessionQuery && archivedProjects.length > 0) ? (
          <div className="sidebar-project-tree-empty">
            {loading
              ? t("sidebar.loading")
              : error
                ? (
                  // A failed list load must not read as "no projects": that
                  // offers "Add project" as if the user's sessions were gone.
                  <div className="sidebar-empty-action" role="alert">
                    <span className="sidebar-empty-text" title={error}>{t("sidebar.loadFailed")}</span>
                    <button
                      type="button"
                      className="sidebar-empty-add"
                      onClick={() => void loadSessions(true, true)}
                    >
                      <span>{t("common.retry")}</span>
                    </button>
                  </div>
                )
              : trimmedSessionQuery
                ? t("sidebar.noMatchingSessions")
                : (
                  <div className="sidebar-empty-action">
                    <span className="sidebar-empty-text">{t("sidebar.noProjects")}</span>
                    <button
                      type="button"
                      className="sidebar-empty-add"
                      onClick={(event) => toggleAddProject(event.currentTarget)}
                      aria-haspopup={onNewRemoteSession ? "menu" : undefined}
                      aria-expanded={onNewRemoteSession ? addProjectButton?.classList.contains("sidebar-empty-add") ?? false : undefined}
                      title={t("sidebar.addProject")}
                      aria-label={t("sidebar.addProject")}
                    >
                      <AtelierIcon kind="plus" size={14} />
                      <span>{t("sidebar.addProject")}</span>
                    </button>
                  </div>
                )}
          </div>
        ) : projectViewMode === "timeline"
          ? renderTimeline()
          : activeProjects.map((group) => renderProjectGroup(group)))}
        {!projectsSectionFolded && archivedProjects.length > 0 && (
          <ArchivedProjectsSection
            count={archivedProjects.length}
            expanded={archiveShown}
            runningCount={archivedProjects.reduce((sum, group) => sum + group.runningIds.size, 0)}
            unreadCount={archivedProjects.reduce((sum, group) => sum + group.unreadIds.size, 0)}
            onToggle={() => setArchiveExpanded(!archiveExpanded)}
            t={t}
          >
            {archivedProjects.map((group) => renderProjectGroup(group, true))}
          </ArchivedProjectsSection>
        )}
      </div>
      </SessionSearch>
      {chatsMenuOpen && chatsMenuPos && (
        <ChatsSectionMenu
          menuRef={chatsMenuRef}
          pos={chatsMenuPos}
          onClose={closeChatsMenu}
          canCollapse={!chatsCollapsed}
          canExpand={chatsCollapsed}
          onCollapse={() => {
            setChatsFolded(true);
            closeChatsMenu();
          }}
          onExpand={() => {
            setChatsFolded(false);
            closeChatsMenu();
          }}
        />
      )}
      {projectViewMenuOpen && projectViewMenuPos && (
        <ProjectViewMenu
          menuRef={projectViewMenuRef}
          pos={projectViewMenuPos}
          anchor={projectViewMenuAnchor}
          mode={projectViewMode}
          canCollapseAll={canCollapseAllProjects}
          canExpandAll={canExpandAllProjects}
          controlsDisabled={projectViewMode !== "grouped"}
          onModeChange={changeProjectViewMode}
          onCollapseAll={collapseAllProjects}
          onExpandAll={expandAllProjects}
          onClose={closeProjectViewMenu}
        />
      )}
      {projectPathHint && createPortal(
        <div
          className="sidebar-project-path-hint"
          aria-hidden="true"
          style={{ top: projectPathHint.top, left: projectPathHint.left, height: projectPathHint.height, maxWidth: `min(60vw, 640px, ${Math.max(0, window.innerWidth - projectPathHint.left - 8)}px)` }}
        >
          <PathLabel text={projectPathHint.root} style={{ lineHeight: 1 }} />
        </div>,
        document.body,
      )}
      {projectSessionsDelete && createPortal(
        <ChatConfirmDialog
          title={t("sidebar.deleteProjectSessionsHeading", { name: projectSessionsDelete.name })}
          subject={shortenPath(projectSessionsDelete.root)}
          body={projectSessionsDelete.kept > 0
            ? `${t("sidebar.deleteProjectSessionsMessage")} ${t("sidebar.deleteProjectSessionsRunning", { count: projectSessionsDelete.kept })}`
            : t("sidebar.deleteProjectSessionsMessage")}
          confirmLabel={t("sidebar.delete")}
          cancelLabel={t("sidebar.cancel")}
          danger
          busy={projectSessionsDeleting}
          error={projectSessionsDeleteError}
          onCancel={() => {
            if (projectSessionsDeleting) return;
            setProjectSessionsDelete(null);
            setProjectSessionsDeleteError(null);
          }}
          onConfirm={() => { void performProjectSessionsDelete(); }}
        />,
        document.body,
      )}
      {projectMenu && (projectMenuPos || projectMenu.composer) && (
        <ProjectContextMenu
          menuRef={projectMenuRef}
          projectRoot={projectMenu.root}
          pos={projectMenuPos ?? { top: 0, left: 0 }}
          anchor={projectMenuAnchor}
          view={projectMenuView}
          branchMenu={projectBranchMenu}
          branchLoading={projectBranchLoading}
          selectedCwd={selectedCwd}
          switchingBranch={wtSwitchingBranch}
          fetching={worktreeActions.fetching}
          worktreeBusy={worktreeActions.busy}
          worktreeError={worktreeActions.error}
          confirmRemove={worktreeActions.confirmRemove}
          newBranch={worktreeActions.newBranch}
          canReveal={isTauriDesktop() || fileManagerAvailability?.supported === true}
          revealLabel={revealProjectLabel}
          projectRevealError={projectRevealError}
          t={t}
          onShowBranches={() => showProjectMenuView(projectMenu.root, "branches")}
          onShowWorktrees={() => showProjectMenuView(projectMenu.root, "worktrees")}
          onShowNewWorktree={() => showProjectMenuView(projectMenu.root, "new-worktree")}
          composer={Boolean(projectMenu.composer)}
          host={projectMenu.composer?.host}
          onBackToActions={projectMenu.composer?.back ?? (() => showProjectMenuView(projectMenu.root, "actions"))}
          onClose={projectMenu.composer?.close ?? closeProjectMenu}
          onOpenTerminal={onOpenTerminal ? () => {
            const cwd = projectMenu.root;
            closeProjectMenu();
            onOpenTerminal(cwd);
          } : undefined}
          onReveal={() => void revealProjectInFileManager(projectMenu.root)}
          archived={projectMenu.archived === true}
          onArchive={() => archiveProject(projectMenu.root)}
          onRestore={() => restoreProject(projectMenu.root)}
          pinned={pinnedProjects.has(projectUiIdentity(projectMenu.root))}
          onTogglePin={() => {
            const root = projectMenu.root;
            closeProjectMenu();
            toggleProjectPin(root);
          }}
          deleteSessionsCount={projectSessionsToDelete(projectMenu.root).ids.length}
          onDeleteSessions={() => {
            const root = projectMenu.root;
            closeProjectMenu();
            requestProjectSessionsDelete(root);
          }}
          onSwitchBranch={(branch) => void handleSwitchProjectBranch(projectMenu.root, branch)}
          onFetch={() => void worktreeActions.fetchBranches(projectMenu.root)}
          onSelectWorktree={(path) => {
            projectMenu.composer?.close();
            setSelectedCwd(path);
            closeProjectMenu();
          }}
          onRequestRemove={projectMenu.composer ? undefined : worktreeActions.requestRemove}
          onConfirmRemove={(removal) => void worktreeActions.remove(projectMenu.root, removal)}
          onCancelRemove={worktreeActions.cancelRemove}
          onNewBranchChange={worktreeActions.setNewBranch}
          onCreateWorktree={() => void worktreeActions.create(projectMenu.root)}
        />
      )}
      {continueChat && (
        <div className="project-picker-modal-overlay" role="dialog" aria-modal="true" aria-label={t("sidebar.continueInProject")} onClick={() => setContinueChat(null)}>
          <div className="project-picker-modal-shell" onClick={(e) => e.stopPropagation()}>
            <ProjectPicker
              recentProjects={recentProjects}
              selectedCwd={null}
              selectedProject={null}
              homeDir={homeDir}
              onSelectCwd={(cwd) => void continueChatInProject(continueChat, cwd)}
              variant="block"
            />
          </div>
        </div>
      )}
      {addProjectButton && <RemoteWorkspaceAddMenu trigger={addProjectButton} close={closeAddProject}
        openLocal={() => { closeAddProject(); void handleAddProject(); }}
        openRemote={() => { closeAddProject(); openRemoteDialog(); }} />}
      {remoteDialog && onNewRemoteSession && <RemoteWorkspaceDialog key={remoteDialog.serverId} preferredServerId={remoteDialog.serverId}
        servers={remoteCatalog === null ? null : remoteCatalog?.servers} workspaces={remoteWorkspaces} close={closeRemoteDialog}
        openDraft={(target) => {
          closeRemoteDialog();
          setSessionQuery("");
          setContentSearch(false);
          writeProjectsSectionCollapsed(false);
          onNewRemoteSession(target);
        }} />}
      {projectPickerOpen && (
        <div className="project-picker-modal-overlay" role="dialog" aria-modal="true" aria-label={t("sidebar.addProject")} onClick={() => setProjectPickerOpen(false)}>
          <div className="project-picker-modal-shell" onClick={(e) => e.stopPropagation()}>
            <ProjectPicker
              recentProjects={recentProjects}
              selectedCwd={selectedCwdProp && !isChatCwd(selectedCwdProp) ? selectedCwdProp : null}
              selectedProject={selectedProjectRoot}
              homeDir={homeDir}
              onSelectCwd={(cwd, validated) => {
                activateAddedProject(cwd, validated);
                setProjectPickerOpen(false);
              }}
              variant="block"
            />
          </div>
        </div>
      )}
    </div>
  );
}

function SessionFamilyItem({
  node,
  depth = 0,
  selectedSessionId,
  runningSessionIds,
  unreadSessionIds,
  onSelectSession,
  onRenamed,
  onSessionDeleted,
  onContinueInProject,
  chatActions,
  archiveActions,
  onFork,
  familySessions,
  showMatchingDescendants = false,
  sideFamily,
  subtitle,
  sessionsById,
}: {
  node: SessionTreeNode;
  familySessions?: SessionInfo[];
  /** This tree was built from matching sessions only; do not fold any of them. */
  showMatchingDescendants?: boolean;
  /** Every listed session, to name a fork's source in its row's tooltip (#237). */
  sessionsById?: ReadonlyMap<string, SessionInfo>;
  /** C1: the family a side chat row is numbered in, as its tab and the Agents panel number it. */
  sideFamily?: SessionInfo[];
  depth?: number;
  selectedSessionId: string | null;
  runningSessionIds: Set<string>;
  unreadSessionIds: Set<string>;
  onSelectSession: (s: SessionInfo) => void;
  onRenamed?: () => void;
  onSessionDeleted?: (id: string) => void;
  /** Chats only: copy the conversation into a project. */
  onContinueInProject?: (session: SessionInfo) => void;
  /** Chats only: pin and archive, which the row menu offers beside the other actions. */
  chatActions?: ChatRowActions;
  /** Project sessions: archive or restore this session (#200). */
  archiveActions?: SessionArchiveActions;
  /** Project sessions: copy the current branch into a new session (S4). */
  onFork?: (session: SessionInfo) => void;
  /** Cross-project context, shown by the chronological sidebar view. */
  subtitle?: string;
}) {
  const { t } = useI18n();
  const isCloudWorkspaceHint = (cwd: string) => node.session.source === "worker" || isCloudProjectHint(cwd);
  // Subagent runs and side chats start folded under their row; the rows the
  // user unfolds are remembered (#237). Folded, the row still carries their
  // running and selected state (familySessions) and shows how many there are.
  const expandedRows = useSyncExternalStore(subscribeExpandedSubagentRows, readExpandedSubagentRows, serverExpandedSubagentRows);
  const hasChildren = node.children.length > 0;
  const collapsed = hasChildren && !showMatchingDescendants && !expandedRows.has(node.session.id);
  const childCount = hasChildren ? countTreeDescendants(node) : 0;
  const selectedInChildren = Boolean(selectedSessionId)
    && node.session.id !== selectedSessionId
    && treeContainsSession(node, selectedSessionId!);
  // A selected subagent (opened from the Agents panel, a link, a restore) must
  // be visible in the tree: unfold the rows above it.
  useEffect(() => {
    if (collapsed && selectedInChildren) setSubagentRowExpanded(node.session.id, true);
  }, [collapsed, node.session.id, selectedInChildren]);
  const forkOriginId = node.session.relation?.kind === "fork"
    ? node.session.relation.originSessionId ?? node.session.parentSessionId
    : undefined;
  const forkOrigin = forkOriginId ? sessionsById?.get(forkOriginId) : undefined;

  return (
    <div
      className="session-tree-item"
      data-session-depth={depth}
      aria-level={depth + 1}
      style={depth > 0 ? { marginLeft: depth * 14 } : undefined}
    >
      <div style={{ position: "relative" }}>
        <SessionItem
          session={node.session}
          isSubagentChild={Boolean(node.session.relation?.kind === "subagent")}
          isSelected={familySessions
            ? familySessions.some((session) => session.id === selectedSessionId)
            : node.session.id === selectedSessionId}
          isRunning={familySessions
            ? familySessions.some((session) => runningSessionIds.has(session.id))
            : runningSessionIds.has(node.session.id)}
          isUnread={unreadSessionIds.has(node.session.id)}
          onClick={() => onSelectSession(node.session)}
          onRenamed={onRenamed}
          onDeleted={(id) => onSessionDeleted?.(id)}
          onContinueInProject={depth === 0 ? onContinueInProject : undefined}
          chatActions={depth === 0 ? chatActions : undefined}
          archiveActions={depth === 0 ? archiveActions : undefined}
          onFork={depth === 0 && !isCloudWorkspaceHint(node.session.cwd) ? onFork : undefined}
          sideTitle={node.session.relation?.kind === "side" ? sideChatTitle(node.session, t("sideChat.title"), sideFamily ?? familySessions ?? []) : undefined}
          hasChildren={hasChildren}
          childCount={childCount}
          collapsed={collapsed}
          onToggleCollapse={showMatchingDescendants ? undefined : () => setSubagentRowExpanded(node.session.id, collapsed)}
          isFork={node.session.relation?.kind === "fork"}
          forkSourceTitle={forkOrigin ? sessionRowTitle(forkOrigin) : undefined}
          subtitle={subtitle}
        />
      </div>
      {hasChildren && !collapsed && (
        <div>
          {node.children.map((child) => (
            <SessionFamilyItem
              key={child.session.id}
              node={child}
              depth={depth + 1}
              selectedSessionId={selectedSessionId}
              runningSessionIds={runningSessionIds}
              unreadSessionIds={unreadSessionIds}
              onSelectSession={onSelectSession}
              onRenamed={onRenamed}
              onSessionDeleted={onSessionDeleted}
              sideFamily={sideFamily ?? familySessions}
              showMatchingDescendants={showMatchingDescendants}
              subtitle={subtitle}
              sessionsById={sessionsById}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function RunningSessionIndicator() {
  const { t } = useI18n();
  return (
    <span
      title={t("sidebar.agentRunning")}
      aria-label={t("sidebar.agentRunning")}
      style={{
        width: 14,
        height: 14,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        color: "var(--accent)",
      }}
    >
      <AtelierIcon kind="spinner" size={14} className="session-running-spinner" style={{ display: "block" }} />
    </span>
  );
}

function UnreadSessionIndicator() {
  const { t } = useI18n();
  return (
    <span
      title={t("sidebar.newActivity")}
      aria-label={t("sidebar.newSessionActivity")}
      style={{
        width: 14,
        height: 14,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        color: "#0891b2",
      }}
    >
      <AtelierIcon kind="unread" size={14} style={{ display: "block" }} />
    </span>
  );
}

/**
 * Compact per-project activity badges for the workspace selector dropdown items:
 * a spinning running icon + count and an unread dot + count. Renders nothing
 * when the project has no activity. Counts share the accent / unread colors of
 * the per-session indicators so the two stay visually consistent.
 */
/* eslint-disable-next-line @typescript-eslint/no-unused-vars */
function showProjectActivity(
  activity: { running: number; unread: number } | undefined,
  t: (key: string) => string,
): ReactNode {
  if (!activity || (activity.running === 0 && activity.unread === 0)) return null;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0, marginLeft: 6 }}>
      {activity.running > 0 && (
        <span
          title={t("sidebar.agentRunning")}
          aria-label={`${t("sidebar.agentRunning")} (${activity.running})`}
          style={{ display: "inline-flex", alignItems: "center", gap: 3, color: "var(--accent)", fontSize: "var(--fs-micro)", fontFamily: "var(--font-mono)" }}
        >
          <AtelierIcon kind="spinner" size={12} className="session-running-spinner" style={{ display: "block" }} />
          {activity.running}
        </span>
      )}
      {activity.unread > 0 && (
        <span
          title={t("sidebar.newSessionActivity")}
          aria-label={`${t("sidebar.newSessionActivity")} (${activity.unread})`}
          style={{ display: "inline-flex", alignItems: "center", gap: 3, color: "#0891b2", fontSize: "var(--fs-micro)", fontFamily: "var(--font-mono)" }}
        >
          <span style={{ width: 6, height: 6, borderRadius: "50%", background: "currentColor", display: "inline-block" }} />
          {activity.unread}
        </span>
      )}
    </span>
  );
}

interface SessionArchiveActions {
  archived: boolean;
  onToggleArchive: () => void;
  /** S2: a project session can be pinned like a chat; absent where a row offers no pin. */
  pinned?: boolean;
  onTogglePin?: () => void;
}

interface ChatRowActions extends SessionArchiveActions {
  pinned: boolean;
  onTogglePin: () => void;
}

function SessionItem({
  session,
  isSelected,
  isRunning,
  isUnread,
  onClick,
  onRenamed,
  onDeleted,
  onContinueInProject,
  chatActions,
  archiveActions,
  onFork,
  sideTitle,
  hasChildren = false,
  childCount = 0,
  collapsed = false,
  onToggleCollapse,
  isSubagentChild = false,
  isFork = false,
  forkSourceTitle,
  subtitle,
}: {
  session: SessionInfo;
  isSelected: boolean;
  isRunning?: boolean;
  isUnread?: boolean;
  onClick: () => void;
  onRenamed?: () => void;
  onDeleted?: (id: string) => void;
  onContinueInProject?: (session: SessionInfo) => void;
  chatActions?: ChatRowActions;
  archiveActions?: SessionArchiveActions;
  onFork?: (session: SessionInfo) => void;
  /** C1: a side chat's numbered name ("Side chat 2") while it has none of its own. */
  sideTitle?: string;
  hasChildren?: boolean;
  /** Subagent runs and side chats below this row, shown beside its fold toggle. */
  childCount?: number;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  isSubagentChild?: boolean;
  /** A fork: a row of its own, with the fork glyph instead of the chat bubble. */
  isFork?: boolean;
  /** The fork's source session, named in the row's tooltip when it is listed. */
  forkSourceTitle?: string;
  /** Cross-project context; omitted inside the project tree where the group already names it. */
  subtitle?: string;
}) {
  const { locale, t } = useI18n();
  const [hovered, setHovered] = useState(false);
  // Coarse pointers have no hover: the "…" action menu must be permanently
  // visible there, otherwise rename/delete are unreachable on touch.
  const [touchMode, setTouchMode] = useState(false);
  // Downstream hook (extensions/desktop) may claim the row's context menu;
  // when it handles the event the built-in menu never opens.
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Folder-owning chats add the optional Trash checkbox to the shared confirmation.
  const [folderDeleteOpen, setFolderDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);
  const [treeFocused, setTreeFocused] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  // Select the whole name once the rename input is mounted (startRename's
  // immediate setTimeout can fire before the input exists).
  useEffect(() => {
    if (renaming) {
      const id = requestAnimationFrame(() => inputRef.current?.select());
      return () => cancelAnimationFrame(id);
    }
  }, [renaming]);

  useEffect(() => {
    setTouchMode(window.matchMedia?.("(hover: none)").matches ?? false);
  }, []);

  const projects = useWorkerProject();
  const worker: ProjectWorker | undefined = session.worker;
  const finished = worker && (worker.finished || projects.finished.has(session.id));
  const workerRow = isWorkerRow(session);
  const cloud = workerRow || isCloudProjectHint(session.cwd);
  const showActions = hovered || treeFocused || touchMode || menuOpen ? !workerRow : false;

  // A stored first message may be an SDK-expanded <skill> block; collapse it
  // back to the compact /skill:name args command the user typed before using
  // it as the auto-name fallback, mirroring MessageView's rendering.
  const displayFirstMessage = session.firstMessage === NO_USER_TEXT ? t("appshell.untitledTask")
    : skillExpansionToCommand(session.firstMessage) ?? session.firstMessage;
  const title = sideTitle ?? (session.name || displayFirstMessage.slice(0, 50) || session.id.slice(0, 12));

  const startRename = useCallback(() => {
    if (workerRow) return;
    if (session.transient) return;
    setRenameValue(session.name ?? "");
    setRenaming(true);
  }, [session.name, session.transient, workerRow]);

  const beginDeleteConfirmation = useCallback(() => {
    if (workerRow) return;
    if (session.transient) return;
    setDeleteError(null);
    if (session.chatFolder) setFolderDeleteOpen(true);
    else setConfirmDelete(true);
  }, [session.chatFolder, session.transient, workerRow]);

  const reportActionError = useCallback((message: string) => {
    appNotify.error({ message });
  }, []);

  const commitRename = useCallback(async () => {
    const name = renameValue.trim();
    setRenaming(false);
    // No-op when unchanged: the fallback title (first message / id) isn't a
    // real stored name, so don't persist it as one. (The rename input seeds
    // from the same collapsed displayFirstMessage, so an untouched rename of
    // a skill-invoked session stays a no-op instead of persisting raw XML.)
    if (renameValue === title || name === (session.name ?? "")) return;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(d.error ?? `HTTP ${res.status}`);
      }
      onRenamed?.();
    } catch (e) {
      reportActionError(t("sidebar.renameFailed", { error: e instanceof Error ? e.message : String(e) }));
    }
  }, [renameValue, session.id, session.name, onRenamed, reportActionError, t, title]);

  const performDelete = useCallback(async (trashChatFolder = false) => {
    if (session.transient) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(session.id)}${trashChatFolder ? "?chatFolder=trash" : ""}`,
        { method: "DELETE" },
      );
      if (!res.ok) {
        const d = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(d.error ?? `HTTP ${res.status}`);
      }
      setConfirmDelete(false);
      setFolderDeleteOpen(false);
      onDeleted?.(session.id);
    } catch (e) {
      setDeleting(false);
      const message = t("sidebar.deleteFailed", { error: e instanceof Error ? e.message : String(e) });
      if (confirmDelete || folderDeleteOpen) setDeleteError(message);
      else reportActionError(message);
    }
  }, [session.id, session.transient, onDeleted, reportActionError, t, confirmDelete, folderDeleteOpen]);

  const archive: SessionArchiveActions | undefined = chatActions ?? archiveActions;
  // Chats always offer a pin; a project session does when its list passes one (S2).
  const pin = useMemo(
    () => (archive?.onTogglePin ? { pinned: archive.pinned === true, onTogglePin: archive.onTogglePin } : undefined),
    [archive],
  );

  // "…" menu: fixed-position portal so the sidebar's overflow/backdrop-filter can't clip it
  const MENU_WIDTH = 190;
  // Desktop shell: the same actions as the DOM menu below, as a native popup.
  // `menuOpen` stays true while it is up so the trailing "…" button does not
  // swap back to the timestamp; `menuPos` stays null, so no DOM menu renders.
  const showNativeSessionMenu = useCallback(async (at: NativeMenuPoint): Promise<boolean> => {
    if (session.transient || !canUseNativeMenu()) return false;
    setMenuOpen(true);
    const shown = await showNativeMenu([
      { label: t("sidebar.rename"), onSelect: startRename },
      ...(onFork ? [{ label: t("sidebar.fork"), onSelect: () => onFork(session) }] : []),
      ...(pin
        ? [{ label: t(pin.pinned ? "sidebar.unpinChat" : "sidebar.pinChat"), onSelect: pin.onTogglePin }]
        : []),
      ...(onContinueInProject
        ? [{ label: t("sidebar.continueInProject"), onSelect: () => onContinueInProject(session) }]
        : []),
      ...(archive
        ? [{ label: t(archive.archived ? "sidebar.unarchiveChat" : "sidebar.archiveChat"), onSelect: archive.onToggleArchive }]
        : []),
      { label: t("sidebar.delete"), onSelect: beginDeleteConfirmation },
      { kind: "separator" },
      {
        label: `${formatRelativeTime(session.modified, locale)} · ${t("sidebar.messagesCount", { count: session.messageCount })}`,
        disabled: true,
      },
      ...((session.compactionCount ?? 0) > 0
        ? [{ label: t("sidebar.compactionCount", { count: session.compactionCount ?? 0 }), disabled: true }]
        : []),
      ...(session.worktreeBranch ? [{ label: session.worktreeBranch, disabled: true }] : []),
    ], at);
    setMenuOpen(false);
    return shown;
  }, [archive, beginDeleteConfirmation, onContinueInProject, onFork, pin, session, locale, startRename, t]);

  const toggleMenu = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    if (menuOpen) { setMenuOpen(false); return; }
    const rect = e.currentTarget.getBoundingClientRect();
    const openDomMenu = () => {
      const left = Math.max(8, Math.min(rect.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - 8));
      setMenuPos({ top: rect.bottom + 4, left });
      // The menu measures itself and flips above the row when the space below
      // is too small, so the delete entry stays reachable.
      setMenuAnchor({ top: rect.top, bottom: rect.bottom, right: rect.right });
      setMenuOpen(true);
    };
    if (!finished && canUseNativeMenu()) {
      void showNativeSessionMenu(menuPointBelow(e.currentTarget)).then((shown) => {
        if (!shown) openDomMenu();
      });
      return;
    }
    openDomMenu();
  }, [finished, menuOpen, showNativeSessionMenu]);

  const handleContextMenu = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (finished) { e.preventDefault(); return toggleMenu(e); }
    if (workerRow) return;
    const handled = !cloud && dispatchSessionRowContextMenu({
      id: session.id,
      path: session.path,
      cwd: session.cwd,
      name: session.name,
      clientX: e.clientX,
      clientY: e.clientY,
      refresh: () => { onRenamed?.(); },
    });
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    // Replace the webview's own context menu (Reload / Inspect) with the row's actions.
    if (isTauriDesktop() && !session.transient) {
      // Suppresses the webview menu (Reload / Inspect); the row actions open
      // natively only while native popups are on, otherwise via the "…" button.
      e.preventDefault();
      e.stopPropagation();
      void showNativeSessionMenu({ x: e.clientX, y: e.clientY });
    }
  }, [finished, toggleMenu, cloud, workerRow, onRenamed, session.cwd, session.id, session.name, session.path, session.transient, showNativeSessionMenu]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (menuButtonRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !isImeComposing(ev)) {
        ev.preventDefault();
        setMenuOpen(false);
      }
    };
    const onScrollOrResize = () => setMenuOpen(false);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [menuOpen]);

  // The menu's real height decides whether it opens downward or upward.
  const placedMenuPos = useMenuPlacement(menuOpen ? menuAnchor : null, menuRef);


  // Fixed-height outer wrapper — content swaps in place so the list never reflows
  return (
    <div
      ref={rowRef}
      className={`session-item${isSelected ? " is-selected" : ""}${finished ? " is-finished" : ""}${isRunning ? " is-running" : ""}${isUnread ? " is-unread" : ""}`}
      data-sidebar-tree-row
      tabIndex={0}
      role="treeitem"
      aria-selected={isSelected}
      aria-expanded={hasChildren ? !collapsed : undefined}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setTreeFocused(false);
      }}
      onClick={confirmDelete || renaming ? undefined : onClick}
      onKeyDown={(e) => handleSidebarTreeKeyDown(e, {
        activate: () => {
          if (!confirmDelete && !renaming) onClick();
        },
        expand: () => {
          if (hasChildren && collapsed) onToggleCollapse?.();
        },
        collapse: () => {
          if (hasChildren && !collapsed) onToggleCollapse?.();
        },
        rename: startRename,
        requestDelete: beginDeleteConfirmation,
      })}
      onContextMenu={confirmDelete || renaming ? undefined : handleContextMenu}
      onMouseEnter={() => {
        setHovered(true);
        if (!isRunning && !isSelected) prefetchSessionData(session.id);
      }}
      onPointerDown={() => {
        if (!isRunning && !isSelected) prefetchSessionData(session.id);
      }}
      onFocus={() => setTreeFocused(true)}
      onMouseLeave={() => { setHovered(false); }}
      style={{
        height: SESSION_LIST_ITEM_HEIGHT,
        display: "flex",
        alignItems: "center",
        paddingLeft: 11,
        paddingRight: 8,
        cursor: renaming ? "default" : "pointer",
        background: isSelected ? "var(--bg-selected)" : (hovered || treeFocused || menuOpen) ? "var(--bg-hover)" : "transparent",
        borderLeft: isSelected ? "2px solid var(--accent)" : "2px solid transparent",
        transition: "background var(--dur-fast) var(--ease-native)",
        opacity: deleting ? 0.5 : 1,
        gap: 6,
        overflow: "hidden",
      }}
    >
      {renaming ? (
        /* ── Rename: input fills the same row ── */
        <input
          ref={inputRef}
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") commitRename();
            if (e.key === "Escape") setRenaming(false);
          }}
          autoFocus
          style={{
            flex: 1,
            fontSize: "var(--fs-caption)",
            padding: "3px 8px",
            border: "var(--hairline) solid var(--accent)",
            borderRadius: "var(--radius-sm)",
            outline: "none",
            background: "var(--bg)",
            color: "var(--text)",
            height: 26,
          }}
        />
      ) : (
        /* ── Normal view: single line — leading icon + title + "…" menu ── */
        <>
          {cloud && <AtelierIcon kind={isSubagentChild ? "cloudAgent" : "cloud"} size={14} className="session-item-glyph"
            aria-label={t("sidebar.cloudSession")} role="img" style={{ flexShrink: 0, color: isSubagentChild ? "var(--accent)" : "var(--text-dim)" }} />}
          {/* Cloud identity remains visible beside the existing activity or fork glyph. */}
          {isRunning ? (
            <RunningSessionIndicator />
          ) : isUnread ? (
            <UnreadSessionIndicator />
          ) : isSubagentChild && !cloud ? (
            <AtelierIcon kind={agentMark(session.cwd)} size={12} style={{ flexShrink: 0, color: "var(--accent)" }} />
          ) : isFork ? (
            <AtelierIcon
              kind="fork"
              size={14}
              className="session-item-glyph session-item-fork-glyph"
              aria-label={t("sidebar.forkRow")}
              role="img"
              style={{ flexShrink: 0, color: "var(--text-dim)" }}
            />
          ) : !cloud ? (
            <AtelierIcon kind="chat" size={14} className="session-item-glyph" style={{ flexShrink: 0, color: "var(--text-dim)" }} />
          ) : null}
          <span
            className="session-item-title"
            title={[
              subtitle ? `${title} · ${subtitle}` : title,
              isFork ? (forkSourceTitle ? t("sidebar.forkedFrom", { title: forkSourceTitle }) : t("sidebar.forkRow")) : null,
            ].filter(Boolean).join("\n")}
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              fontSize: "var(--fs-body)",
              fontWeight: "var(--fw-regular)",
              lineHeight: 1.4,
              color: "var(--text)",
            }}
          >
            {title}
          </span>
          {finished && <span className="worker-session-badge">{t("projects.finished")}</span>}
          {session.worker?.offline && <span className="worker-session-badge">{t("worker.offline")}</span>}
          {session.worker?.workerOutdated && <span className="worker-session-badge">{t("worker.outdated")}</span>}
          {pin?.pinned && (
            <AtelierIcon kind="pin" size={12} className="session-item-pin" aria-label={t("sidebar.unpinChat")} />
          )}
          {subtitle && (
            <span className="session-item-project" title={subtitle}>
              {subtitle}
            </span>
          )}

          {/* Fold toggle for the subagent runs and side chats below: folded
              by default, with their count so a folded row says what it holds (#237). */}
          {hasChildren && onToggleCollapse && (
            <button
              type="button"
              className={`session-item-children-toggle${collapsed ? " is-collapsed" : ""}`}
              onClick={(e) => { e.stopPropagation(); onToggleCollapse?.(); }}
              title={t(collapsed ? "sidebar.expandSubagentsCount" : "sidebar.collapseSubagentsCount", { count: childCount })}
              aria-label={t(collapsed ? "sidebar.expandSubagentsCount" : "sidebar.collapseSubagentsCount", { count: childCount })}
              aria-expanded={!collapsed}
            >
              <AtelierIcon kind={agentMark(session.cwd)} size={11} className="session-item-children-glyph" />
              <span className="session-item-children-count">{childCount}</span>
              <AtelierIcon kind="down" size={10} className="session-item-children-chevron" />
            </button>
          )}

          {/* Trailing slot: the row's last-activity time at rest, swapped in
              place for the "…" action button on hover (always the button on
              touch devices, which have no hover, and while its menu is open,
              since the pointer then sits on the portal). Transient runtime
              rows expose no disk-backed actions and have no reliable time.
              The time and the button share one grid cell and the time stays
              laid out (hidden) under the button, so the slot is as wide as the
              wider of the two: a long label ("19小时") never spills over the
              title, and the title never reflows on hover. */}
          {!session.transient && (
            <div
              className="session-item-trailing"
            >
              <span
                className="session-item-time"
                title={formatRelativeTime(session.modified, locale)}
                aria-hidden={finished || showActions || undefined}
                style={{
                  fontSize: "var(--fs-micro)", lineHeight: 1, color: "var(--text-dim)",
                  whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums",
                  paddingRight: 2,
                  visibility: finished || showActions ? "hidden" : undefined,
                }}
              >
                {formatCompactRelativeTime(session.modified, locale)}
              </span>
              {finished || showActions ? (
                <button
                  ref={menuButtonRef}
                  onClick={toggleMenu}
                  title={t("sidebar.moreActions")}
                  aria-label={t("sidebar.moreActions")}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  className={`session-item-more${menuOpen ? " is-open" : ""}`}
                >
                  <span className="session-item-more-icon" aria-hidden="true">
                    <AtelierIcon kind="more" size={14} />
                  </span>
                </button>
              ) : null}
            </div>
          )}

          {menuOpen && menuPos && createPortal(
            <div
              ref={menuRef}
              className="native-popover app-menu session-item-menu"
              role="menu"
              onClick={(e) => e.stopPropagation()}
              style={{
                position: "fixed",
                top: (placedMenuPos ?? menuPos).top,
                left: (placedMenuPos ?? menuPos).left,
                width: MENU_WIDTH, zIndex: 800, padding: 5,
                display: "flex", flexDirection: "column", gap: 1,
              }}
            >
              {finished ? <button role="menuitem" className="worker-resume-item"
                onClick={() => { setMenuOpen(false); projects.open(worker, true); }}>
                {t("projects.resume")}
              </button> : <>
              <button
                role="menuitem"
                onClick={() => { setMenuOpen(false); startRename(); }}
                style={{
                  display: "flex", alignItems: "center", gap: 8,
                  width: "100%", height: 30, padding: "0 8px",
                  background: "transparent", border: 0, borderRadius: "var(--radius-md)",
                  color: "var(--text)", cursor: "pointer",
                  fontSize: "var(--fs-body)", textAlign: "left",
                }}
              >
                <AtelierIcon kind="pencil" size={14} style={{ flexShrink: 0 }} />
                {t("sidebar.rename")}
              </button>
              {onFork && (
                <button
                  role="menuitem"
                  onClick={() => { setMenuOpen(false); onFork(session); }}
                  style={{
                    display: "flex", alignItems: "center", gap: 8,
                    width: "100%", height: 30, padding: "0 8px",
                    background: "transparent", border: 0, borderRadius: "var(--radius-md)",
                    color: "var(--text)", cursor: "pointer",
                    fontSize: "var(--fs-body)", textAlign: "left",
                  }}
                >
                  <AtelierIcon kind="fork" size={14} style={{ flexShrink: 0 }} />
                  {t("sidebar.fork")}
                </button>
              )}
              {pin && (
                <button
                  role="menuitem"
                  onClick={() => { setMenuOpen(false); pin.onTogglePin(); }}
                  style={{
                    display: "flex", alignItems: "center", gap: 8,
                    width: "100%", height: 30, padding: "0 8px",
                    background: "transparent", border: 0, borderRadius: "var(--radius-md)",
                    color: "var(--text)", cursor: "pointer",
                    fontSize: "var(--fs-body)", textAlign: "left",
                  }}
                >
                  <AtelierIcon kind="pin" size={14} active={pin.pinned} style={{ flexShrink: 0 }} />
                  {t(pin.pinned ? "sidebar.unpinChat" : "sidebar.pinChat")}
                </button>
              )}
              {onContinueInProject && (
                <button
                  role="menuitem"
                  onClick={() => { setMenuOpen(false); onContinueInProject(session); }}
                  style={{
                    display: "flex", alignItems: "center", gap: 8,
                    width: "100%", height: 30, padding: "0 8px",
                    background: "transparent", border: 0, borderRadius: "var(--radius-md)",
                    color: "var(--text)", cursor: "pointer",
                    fontSize: "var(--fs-body)", textAlign: "left",
                  }}
                >
                  <AtelierIcon kind="folder" size={14} style={{ flexShrink: 0 }} />
                  {t("sidebar.continueInProject")}
                </button>
              )}
              {archive && (
                <button
                  role="menuitem"
                  onClick={() => { setMenuOpen(false); archive.onToggleArchive(); }}
                  style={{
                    display: "flex", alignItems: "center", gap: 8,
                    width: "100%", height: 30, padding: "0 8px",
                    background: "transparent", border: 0, borderRadius: "var(--radius-md)",
                    color: "var(--text)", cursor: "pointer",
                    fontSize: "var(--fs-body)", textAlign: "left",
                  }}
                >
                  <AtelierIcon kind="archive" size={14} style={{ flexShrink: 0 }} />
                  {t(archive.archived ? "sidebar.unarchiveChat" : "sidebar.archiveChat")}
                </button>
              )}
              <button
                role="menuitem"
                className="is-danger"
                title={t("sidebar.deleteWithShiftClick")}
                onClick={(e) => {
                  setMenuOpen(false);
                  if (e.shiftKey) void performDelete();
                  else beginDeleteConfirmation();
                }}
                style={{
                  display: "flex", alignItems: "center", gap: 8,
                  width: "100%", height: 30, padding: "0 8px",
                  background: "transparent", border: 0, borderRadius: "var(--radius-md)",
                  color: "var(--danger)", cursor: "pointer",
                  fontSize: "var(--fs-body)", textAlign: "left",
                }}
              >
                <AtelierIcon kind="trash" size={14} style={{ flexShrink: 0 }} />
                {t("sidebar.delete")}
              </button>
              <div style={{ height: 1, margin: "4px 3px", background: "var(--border)" }} />
              <div style={{ padding: "3px 8px 5px", color: "var(--text-dim)", fontSize: "var(--fs-micro)", lineHeight: 1.6 }}>
                <div title={session.created}>
                  {formatRelativeTime(session.modified, locale)} · {t("sidebar.messagesCount", { count: session.messageCount })}
                </div>
                {(session.compactionCount ?? 0) > 0 && (
                  <div>{t("sidebar.compactionCount", { count: session.compactionCount ?? 0 })}</div>
                )}
                {session.worktreeBranch && (
                  <div title={`Worktree: ${session.cwd}`} style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--accent)", minWidth: 0 }}>
                    <AtelierIcon kind="git" size={9} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{session.worktreeBranch}</span>
                  </div>
                )}
              </div>
              </>}
            </div>,
            document.body,
          )}

        </>
      )}
      {(confirmDelete || folderDeleteOpen) && createPortal(
        <ChatConfirmDialog
          title={t("sidebar.deleteChatTitle")}
          subject={title}
          body={t("sidebar.deleteChatBody")}
          checkboxLabel={folderDeleteOpen ? t("sidebar.deleteChatFolder") : undefined}
          checkboxDefault
          confirmLabel={t("sidebar.delete")}
          cancelLabel={t("sidebar.cancel")}
          danger
          busy={deleting}
          error={deleteError}
          onCancel={() => {
            setConfirmDelete(false);
            setFolderDeleteOpen(false);
            setDeleteError(null);
            rowRef.current?.focus({ preventScroll: true });
          }}
          onConfirm={(trashFolder) => {
            void performDelete(folderDeleteOpen && trashFolder);
          }}
        />,
        document.body,
      )}
    </div>
  );
}
