"use client";

// Fork-owned: the "…" menu on a project row of the sidebar's project tree —
// switch branch (and fetch remote branches), worktrees (switch, create,
// remove), open a terminal, reveal in the file manager, archive. An archived
// project's menu (the sidebar's Archive group) offers only restore and reveal. Rendered as a
// DOM menu here, or as native popups in the desktop shell (showNative*); the
// steps a native menu cannot do (typing a branch name, confirming a removal)
// open the DOM menu at the same point. SessionSidebar (upstream-owned) keeps
// the menu state and wires the actions in.

import { AppCombobox } from "./AppCombobox";
import { AtelierIcon } from "./AtelierIcon";
import { useEffect, type RefObject } from "react";
import { createPortal } from "react-dom";
import { isImeComposing } from "@/lib/ime";
import { useMenuNavigation } from "@/hooks/useMenuNavigation";
import { useMenuPlacement } from "@/hooks/useMenuPlacement";
import type { MenuAnchor } from "@/lib/menu-placement";
import { showNativeMenu, type NativeMenuEntry, type NativeMenuPoint } from "@/lib/desktop-menu";
import type { TranslationParams } from "@/lib/i18n/types";

export interface WorktreeEntry {
  path: string;
  branch: string | null;
  isMain: boolean;
}

export interface ProjectBranchMenuState {
  root: string;
  isGit: boolean;
  branches: string[];
  remoteBranches: string[];
  worktrees: WorktreeEntry[];
  loaded: boolean;
}

/** Which page of the DOM menu is showing. */
export type ProjectMenuView = "actions" | "branches" | "worktrees" | "new-worktree";

/** A pending worktree removal; `force` once git said it needs --force. */
export interface WorktreeRemoval {
  path: string;
  force: boolean;
}

type Translate = (key: string, params?: TranslationParams) => string;

/** A project's local and remote branches plus its worktrees; empty when the read fails. */
export async function fetchProjectBranchMenu(projectRoot: string): Promise<ProjectBranchMenuState> {
  try {
    const res = await fetch(`/api/worktrees?cwd=${encodeURIComponent(projectRoot)}&branches=1`);
    const data = await res.json().catch(() => ({})) as {
      projectRoot?: string;
      isGit?: boolean;
      branches?: string[];
      remoteBranches?: string[];
      worktrees?: WorktreeEntry[];
    };
    if (!res.ok || data.projectRoot !== projectRoot) throw new Error(`HTTP ${res.status}`);
    return {
      root: projectRoot,
      isGit: data.isGit === true,
      branches: Array.isArray(data.branches) ? data.branches : [],
      remoteBranches: Array.isArray(data.remoteBranches) ? data.remoteBranches : [],
      worktrees: Array.isArray(data.worktrees) ? data.worktrees : [],
      loaded: true,
    };
  } catch {
    return { root: projectRoot, isGit: false, branches: [], remoteBranches: [], worktrees: [], loaded: true };
  }
}

async function readError(res: Response): Promise<{ error?: string; dirty?: boolean; [key: string]: unknown }> {
  return await res.json().catch(() => ({})) as { error?: string; dirty?: boolean };
}

/** `git fetch --prune`, then the fresh branch lists. Throws with git's message on failure. */
export async function fetchRemoteBranches(projectRoot: string): Promise<{ branches: string[]; remoteBranches: string[] }> {
  const res = await fetch("/api/worktrees/fetch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectRoot }),
  });
  const data = await readError(res) as { error?: string; branches?: unknown; remoteBranches?: unknown };
  if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
  return {
    branches: Array.isArray(data.branches) ? data.branches as string[] : [],
    remoteBranches: Array.isArray(data.remoteBranches) ? data.remoteBranches as string[] : [],
  };
}

/** Creates `<repo>-worktrees/<branch>` for an existing or new branch. Throws with git's message on failure. */
export async function createProjectWorktree(projectRoot: string, branch: string): Promise<{ path: string; branch: string }> {
  const res = await fetch("/api/worktrees", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectRoot, branch }),
  });
  const data = await readError(res) as { error?: string; path?: string; branch?: string };
  if (!res.ok || data.error || !data.path) throw new Error(data.error ?? `HTTP ${res.status}`);
  return { path: data.path, branch: data.branch ?? branch };
}

/**
 * Removes a worktree checkout (the branch is kept). Resolves `"needs-force"`
 * when git refuses because the checkout is dirty or has submodules, so the
 * caller can ask again before forcing.
 */
export async function removeProjectWorktree(projectRoot: string, path: string, force: boolean): Promise<"removed" | "needs-force"> {
  const res = await fetch("/api/worktrees", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectRoot, path, force }),
  });
  if (res.ok) return "removed";
  const data = await readError(res);
  if (data.dirty && !force) return "needs-force";
  throw new Error(data.error ?? `HTTP ${res.status}`);
}

/** The checkout a project's menu treats as current: the selected worktree, else the main one. */
export function currentCheckout(worktrees: WorktreeEntry[], selectedCwd: string | null): WorktreeEntry | undefined {
  return worktrees.find((w) => w.path === selectedCwd) ?? worktrees.find((w) => w.isMain);
}

function worktreeLabel(worktree: WorktreeEntry): string {
  return worktree.branch ?? worktree.path;
}

/** Desktop shell: the branch list as a native popup, led by "Fetch from remote". */
export async function showNativeProjectBranchMenu({
  projectRoot, at, selectedCwd, switchingBranch, t, onSwitch, onFetch,
}: {
  projectRoot: string;
  at: NativeMenuPoint;
  selectedCwd: string | null;
  switchingBranch: string | null;
  t: Translate;
  onSwitch: (projectRoot: string, branch: string, loaded: ProjectBranchMenuState) => void;
  onFetch: (projectRoot: string) => void;
}) {
  const data = await fetchProjectBranchMenu(projectRoot);
  const checkout = currentCheckout(data.worktrees, selectedCwd);
  const names = [
    ...data.branches.map((name) => ({ name, remote: false })),
    ...data.remoteBranches.map((name) => ({ name, remote: true })),
  ];
  const fetchEntry: NativeMenuEntry[] = data.isGit
    ? [{ label: t("sidebar.fetchBranches"), onSelect: () => onFetch(projectRoot) }, { kind: "separator" }]
    : [];
  await showNativeMenu(
    [
      ...fetchEntry,
      ...(names.length === 0
        ? [{ label: t("sidebar.noOtherBranches"), disabled: true }]
        : names.map(({ name, remote }) => {
            const holder = data.worktrees.find((w) => w.branch === name && w.path !== checkout?.path);
            const tag = holder ? "worktree" : remote ? t("sidebar.remoteBranchTag") : "";
            return {
              label: tag ? `${name}  ·  ${tag}` : name,
              checked: checkout?.branch === name,
              disabled: switchingBranch !== null,
              onSelect: () => onSwitch(projectRoot, name, data),
            };
          })),
    ],
    at,
  );
}

/**
 * Desktop shell: the worktree list as a native popup. Picking a worktree
 * switches to it; "New worktree…" and "Remove worktree" open the DOM menu at
 * the same point, because a native menu can neither take a branch name nor
 * show the confirmation.
 */
export async function showNativeProjectWorktreeMenu({
  projectRoot, at, selectedCwd, t, onSelect, onNew, onRemove,
}: {
  projectRoot: string;
  at: NativeMenuPoint;
  selectedCwd: string | null;
  t: Translate;
  onSelect: (path: string) => void;
  onNew: (projectRoot: string, at: NativeMenuPoint, loaded: ProjectBranchMenuState) => void;
  onRemove: (projectRoot: string, path: string, at: NativeMenuPoint, loaded: ProjectBranchMenuState) => void;
}) {
  const data = await fetchProjectBranchMenu(projectRoot);
  if (!data.isGit) {
    await showNativeMenu([{ label: t("sidebar.worktreesNeedGit"), disabled: true }], at);
    return;
  }
  const checkout = currentCheckout(data.worktrees, selectedCwd);
  const removable = data.worktrees.filter((w) => !w.isMain);
  await showNativeMenu(
    [
      ...data.worktrees.map((worktree) => ({
        label: worktree.isMain ? `${worktreeLabel(worktree)}  ·  ${t("sidebar.main")}` : worktreeLabel(worktree),
        checked: checkout?.path === worktree.path,
        onSelect: () => onSelect(worktree.path),
      })),
      { kind: "separator" },
      { label: t("sidebar.newWorktree"), onSelect: () => onNew(projectRoot, at, data) },
      ...(removable.length > 0
        ? [{
            kind: "submenu" as const,
            label: t("sidebar.removeWorktree"),
            items: removable.map((worktree) => ({
              label: worktreeLabel(worktree),
              onSelect: () => onRemove(projectRoot, worktree.path, at, data),
            })),
          }]
        : []),
    ],
    at,
  );
}

interface ProjectContextMenuProps {
  menuRef: RefObject<HTMLDivElement | null>;
  projectRoot: string;
  pos: { top: number; left: number };
  /** The "…" button the menu belongs to. The menu flips above it when the
   *  space below is too small for its measured height. */
  anchor: MenuAnchor | null;
  view: ProjectMenuView;
  branchMenu: ProjectBranchMenuState | null;
  branchLoading: boolean;
  selectedCwd: string | null;
  switchingBranch: string | null;
  fetching: boolean;
  worktreeBusy: boolean;
  worktreeError: string | null;
  confirmRemove: WorktreeRemoval | null;
  newBranch: string;
  canReveal: boolean;
  revealLabel: string;
  projectRevealError: string | null;
  t: Translate;
  onShowBranches: () => void;
  onShowWorktrees: () => void;
  onShowNewWorktree: () => void;
  onBackToActions: () => void;
  /** Composer pages are embedded in the right pane, not independently positioned. */
  host?: HTMLElement;
  composer?: boolean;
  onOpenTerminal?: () => void;
  onReveal: () => void;
  /** The project sits in the Archive group: the menu is Restore + Reveal. */
  archived?: boolean;
  onArchive: () => void;
  onRestore: () => void;
  /** S2: the project sits above the others while pinned. */
  pinned?: boolean;
  onTogglePin?: () => void;
  /** Custom project alias (stored in session UI state `projectNames`). */
  onRenameProject?: () => void;
  /** Copies the project's filesystem path to the clipboard. */
  onCopyPath?: () => void;
  /** S6: deletes every session of the project that is not running; null hides it (none to delete). */
  deleteSessionsCount?: number;
  onDeleteSessions?: () => void;
  onSwitchBranch: (branch: string) => void;
  onFetch: () => void;
  onSelectWorktree: (path: string) => void;
  onRequestRemove?: (path: string) => void;
  onConfirmRemove: (removal: WorktreeRemoval) => void;
  onCancelRemove: () => void;
  onNewBranchChange: (value: string) => void;
  onCreateWorktree: () => void;
  onClose?: () => void;
}

/** The menu itself; ProjectContextMenu portals it to the document body. */
export function ProjectContextMenuPanel({
  menuRef, projectRoot, pos, anchor, view, branchMenu, branchLoading, selectedCwd, switchingBranch,
  fetching, worktreeBusy, worktreeError, confirmRemove, newBranch,
  canReveal, revealLabel, projectRevealError, t,
  onShowBranches, onShowWorktrees, onShowNewWorktree, onBackToActions, composer = false, onOpenTerminal, onReveal, archived = false, onArchive, onRestore,
  pinned = false, onTogglePin, onRenameProject, onCopyPath, deleteSessionsCount = 0, onDeleteSessions,
  onSwitchBranch, onFetch, onSelectWorktree, onRequestRemove, onConfirmRemove, onCancelRemove,
  onNewBranchChange, onCreateWorktree,
  onClose = () => {},
}: ProjectContextMenuProps) {
  useMenuNavigation(!composer && view !== "new-worktree" && !confirmRemove, menuRef, onClose);
  useEffect(() => {
    if (!composer || view === "new-worktree" || menuRef.current?.contains(document.activeElement)) return;
    menuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]')?.focus({ preventScroll: true });
  }, [composer, menuRef, view]);
  // The menu is far taller than the row that opened it, so its real height is
  // measured after rendering: a row near the bottom of the window flips the
  // menu upward instead of letting it run off the screen.
  const placed = useMenuPlacement(anchor, menuRef);
  const position = placed ?? pos;
  const data = branchMenu?.root === projectRoot ? branchMenu : null;
  const loaded = Boolean(data?.loaded);
  const checkout = data ? currentCheckout(data.worktrees, selectedCwd) : undefined;
  const loadingHint = branchLoading && !loaded && (
    <div className="sidebar-project-context-menu-hint">…</div>
  );
  const errorHint = worktreeError && (
    <div className="sidebar-project-context-menu-hint sidebar-project-context-menu-error" role="alert">{worktreeError}</div>
  );
  const back = (label: string, onClick: () => void) => (
    <button
      type="button"
      role="menuitem"
      className="sidebar-project-context-menu-back"
      onClick={onClick}
    >
      <AtelierIcon kind="left" size={12} style={{ display: "inline-block", verticalAlign: "middle" }} /> {label}
    </button>
  );

  let body;
  if (archived) {
    body = (
      <>
        <button type="button" role="menuitem" onClick={onRestore}>
          {t("sidebar.restoreProject")}
        </button>
        {onCopyPath && (
          <button type="button" role="menuitem" onClick={onCopyPath}>
            {t("sidebar.copyProjectPath")}
          </button>
        )}
        {canReveal && (
          <button type="button" role="menuitem" onClick={onReveal}>
            {revealLabel}
          </button>
        )}
        {projectRevealError && (
          <div className="sidebar-project-context-menu-hint" role="alert">{projectRevealError}</div>
        )}
      </>
    );
  } else if (view === "actions") {
    body = (
      <>
        <button type="button" role="menuitem" onClick={onShowBranches}>
          {t("sidebar.switchBranch")}
        </button>
        <button type="button" role="menuitem" onClick={onShowWorktrees}>
          {t("sidebar.worktrees")}
        </button>
        {onOpenTerminal && (
          <button type="button" role="menuitem" onClick={onOpenTerminal}>
            {t("sidebar.openTerminalHere")}
          </button>
        )}
        {onCopyPath && (
          <button type="button" role="menuitem" onClick={onCopyPath}>
            {t("sidebar.copyProjectPath")}
          </button>
        )}
        {canReveal && (
          <button type="button" role="menuitem" onClick={onReveal}>
            {revealLabel}
          </button>
        )}
        {projectRevealError && (
          <div className="sidebar-project-context-menu-hint" role="alert">{projectRevealError}</div>
        )}
        {onRenameProject && (
          <button type="button" role="menuitem" onClick={onRenameProject}>
            {t("sidebar.renameProject")}
          </button>
        )}
        {onTogglePin && (
          <button type="button" role="menuitem" onClick={onTogglePin}>
            {t(pinned ? "sidebar.unpinProject" : "sidebar.pinProject")}
          </button>
        )}
        <button type="button" role="menuitem" onClick={onArchive}>
          {t("sidebar.archiveProject")}
        </button>
        {onDeleteSessions && deleteSessionsCount > 0 && (
          <button type="button" role="menuitem" className="is-danger" onClick={onDeleteSessions}>
            {t("sidebar.deleteProjectSessions", { count: deleteSessionsCount })}
          </button>
        )}
      </>
    );
  } else if (view === "branches") {
    body = (
      <>
        {back(t(composer ? "sidebar.switchBranch" : "sidebar.moreActions"), onBackToActions)}
        {!composer && <div className="sidebar-project-context-menu-heading">{t("sidebar.switchBranch")}</div>}
        {loadingHint}
        {loaded && data && (
          <>
            {data.isGit && (
              <button
                type="button"
                role="menuitem"
                className="sidebar-project-context-menu-fetch"
                disabled={fetching}
                onClick={onFetch}
                title={t("sidebar.fetchBranchesTitle")}
              >
                <AtelierIcon kind="refresh" size={12} className={fetching ? "sidebar-project-context-menu-branch-spinner" : undefined} />
                <span>{fetching ? t("sidebar.fetchingBranches") : t("sidebar.fetchBranches")}</span>
              </button>
            )}
            {[...data.branches.map((name) => ({ name, remote: false })),
              ...data.remoteBranches.map((name) => ({ name, remote: true }))]
              .map(({ name, remote }) => {
                const isCurrent = checkout?.branch === name;
                const holder = data.worktrees.find((w) => w.branch === name && w.path !== checkout?.path);
                const switching = switchingBranch === name;
                return (
                  <button
                    key={`${remote ? "remote:" : "local:"}${name}`}
                    type="button"
                    role="menuitem"
                    aria-current={isCurrent ? "true" : undefined}
                    disabled={switchingBranch !== null}
                    onClick={() => onSwitchBranch(name)}
                    title={holder
                      ? t("sidebar.branchInWorktreeTitle", { branch: name })
                      : remote
                        ? t("sidebar.branchRemoteTitle")
                        : t("sidebar.switchBranchTitle", { branch: name })}
                  >
                    <span>{name}</span>
                    {holder && <span className="sidebar-project-context-menu-branch-tag">worktree</span>}
                    {remote && !holder && <span className="sidebar-project-context-menu-branch-tag">{t("sidebar.remoteBranchTag")}</span>}
                    {switching && <AtelierIcon kind="refresh" size={12} className="sidebar-project-context-menu-branch-spinner" style={{ display: "inline-block", verticalAlign: "middle" }} />}
                  </button>
                );
              })}
            {data.branches.length === 0 && data.remoteBranches.length === 0 && (
              <div className="sidebar-project-context-menu-hint">{t("sidebar.noOtherBranches")}</div>
            )}
          </>
        )}
        {composer && loaded && !data?.isGit && <div className="sidebar-project-context-menu-hint">{t("sidebar.worktreesNeedGit")}</div>}
        {errorHint}
      </>
    );
  } else if (view === "worktrees") {
    body = (
      <>
        {back(t(composer ? "chat.locationSwitchTree" : "sidebar.moreActions"), onBackToActions)}
        {!composer && <div className="sidebar-project-context-menu-heading">{t("sidebar.switchWorktree")}</div>}
        {loadingHint}
        {loaded && data && !data.isGit && (
          <div className="sidebar-project-context-menu-hint">{t("sidebar.worktreesNeedGit")}</div>
        )}
        {loaded && data?.isGit && (
          <>
            {data.worktrees.map((worktree) => {
              if (confirmRemove?.path === worktree.path) {
                return (
                  <div key={worktree.path} className="sidebar-project-context-menu-confirm" role="group">
                    <span>{confirmRemove.force ? t("sidebar.forceRemoveCheckout") : t("sidebar.confirmRemoveWorktree")}</span>
                    <div className="sidebar-project-context-menu-confirm-actions">
                      <button
                        type="button"
                        className="sidebar-project-context-menu-danger"
                        disabled={worktreeBusy}
                        onClick={() => onConfirmRemove(confirmRemove)}
                      >
                        {confirmRemove.force ? t("sidebar.force") : t("i18n.remove")}
                      </button>
                      <button type="button" onClick={onCancelRemove}>
                        {t("sidebar.cancel")}
                      </button>
                    </div>
                  </div>
                );
              }
              return (
                <div key={worktree.path} className="sidebar-project-context-menu-row">
                  <button
                    type="button"
                    role="menuitem"
                    title={worktree.path}
                    aria-current={checkout?.path === worktree.path ? "true" : undefined}
                    onClick={() => onSelectWorktree(worktree.path)}
                  >
                    <span className="sidebar-project-context-menu-label">{worktreeLabel(worktree)}</span>
                    {worktree.isMain && <span className="sidebar-project-context-menu-branch-tag">{t("sidebar.main")}</span>}
                  </button>
                  {!worktree.isMain && onRequestRemove && (
                    <button
                      type="button"
                      className="worktree-remove-button"
                      disabled={worktreeBusy}
                      title={t("sidebar.removeWorktreeTitle", { path: worktree.path })}
                      aria-label={t("sidebar.removeWorktreeTitle", { path: worktree.path })}
                      onClick={() => onRequestRemove(worktree.path)}
                    >
                      <AtelierIcon kind="trash" size={12} />
                    </button>
                  )}
                </div>
              );
            })}
            <button
              type="button"
              role="menuitem"
              title={t("sidebar.createWorktreeTitle")}
              onClick={onShowNewWorktree}
            >
              {t(composer ? "chat.locationNewTree" : "sidebar.newWorktree")}
            </button>
          </>
        )}
        {errorHint}
      </>
    );
  } else {
    const branchOptions = data?.branches ?? [];
    const canCreate = !worktreeBusy && newBranch.trim().length > 0;
    body = (
      <>
        {back(t(composer ? "chat.locationNewTree" : "sidebar.switchWorktree"), onShowWorktrees)}
        {!composer && <div className="sidebar-project-context-menu-heading">{t("sidebar.newWorktree")}</div>}
        <div className="sidebar-project-context-menu-form">
          <AppCombobox
            autoFocus
            inline={composer}
            value={newBranch}
            options={branchOptions}
            placeholder={t("sidebar.branchName")}
            aria-label={t("sidebar.branchName")}
            onValueChange={onNewBranchChange}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                if (canCreate) onCreateWorktree();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onShowWorktrees();
              }
            }}
          />
          <div className="sidebar-project-context-menu-confirm-actions">
            <button
              type="button"
              className="sidebar-project-context-menu-primary"
              disabled={!canCreate}
              onClick={onCreateWorktree}
            >
              {worktreeBusy ? t("sidebar.creating") : t("sidebar.create")}
            </button>
            <button type="button" onClick={onShowWorktrees}>
              {t("sidebar.cancel")}
            </button>
          </div>
        </div>
        {errorHint}
      </>
    );
  }

  return (
    <div
      ref={menuRef}
      className={composer ? "sidebar-project-context-menu workspace-git-page" : `sidebar-project-context-menu native-popover app-menu${view === "actions" ? "" : " sidebar-project-context-menu--wide"}`}
      style={composer ? undefined : { top: position.top, left: position.left, maxHeight: "min(70vh, 420px)", overflowY: "auto" }}
      onFocus={composer ? (event) => {
        if (event.target instanceof HTMLButtonElement) event.target.scrollIntoView({ block: "nearest" });
      } : undefined}
      onKeyDown={composer ? (event) => {
        if (event.key !== "ArrowLeft" || isImeComposing(event) || event.target instanceof HTMLInputElement) return;
        event.preventDefault();
        if (view === "new-worktree") onShowWorktrees();
        else onBackToActions();
      } : undefined}
      role="menu"
      aria-label={composer ? t(view === "branches" ? "sidebar.switchBranch" : view === "new-worktree" ? "chat.locationNewTree" : "chat.locationSwitchTree") : undefined}
    >
      {body}
    </div>
  );
}

export function ProjectContextMenu(props: ProjectContextMenuProps) {
  return createPortal(<ProjectContextMenuPanel {...props} />, props.host ?? document.body);
}
