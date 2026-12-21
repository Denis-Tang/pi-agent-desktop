"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { useMenuNavigation } from "@/hooks/useMenuNavigation";
import { isImeComposing } from "@/lib/ime";
import { getProjectDisplayName } from "@/lib/project-display";
import { workerWorkspaceKind } from "@/lib/worker-projects";
import { AtelierIcon } from "./AtelierIcon";
import { LocalBranchChoices, LocalProjectChoices, RemoteBranchChoices, WorkLocationChoices, WorkProjectChoices } from "./ComposerWorkLocationChoices";
import { useWorkLocationText } from "./ComposerWorkLocationText";
import { getCloudJSON, rememberRemoteProject } from "./composer-cloud-projects";
import { useRemoteWorkspaces } from "./remote-workspaces";

export interface CloudServer {
  id: string;
  name: string;
  sshHost: string;
  enabled: boolean;
  transport?: "usb" | "ssh";
}

interface CloudServerCatalog {
  servers: CloudServer[];
  revision: string;
}

function isCloudServerCatalog(value: unknown): value is CloudServerCatalog {
  return typeof value === "object" && value !== null
    && "revision" in value && typeof value.revision === "string"
    && "servers" in value && Array.isArray(value.servers)
    && value.servers.every((server) => server && typeof server === "object"
      && typeof server.id === "string" && server.id.trim()
      && typeof server.name === "string" && server.name.trim()
      && typeof server.sshHost === "string" && typeof server.enabled === "boolean"
      && (server.transport === undefined || server.transport === "usb" || server.transport === "ssh"));
}

export function useCloudServerCatalog() {
  const [catalog, setCatalog] = useState<CloudServerCatalog | null>();
  const requested = useRef(false);
  const pending = useRef<AbortController | null>(null);
  const reload = useCallback(() => {
    requested.current = true;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    // Retire previous device/runtime state before looking up the new configuration.
    setCatalog(undefined);
    void getCloudJSON("/api/cloud/servers", controller.signal).then((data) => {
      if (!controller.signal.aborted) setCatalog(isCloudServerCatalog(data) ? data : null);
    }).catch(() => {
      if (!controller.signal.aborted) setCatalog(null);
    }).finally(() => {
      if (pending.current === controller) pending.current = null;
    });
  }, []);
  useEffect(() => {
    const onChange = () => { if (requested.current) reload(); };
    window.addEventListener("pi:cloud-servers-changed", onChange);
    return () => {
      window.removeEventListener("pi:cloud-servers-changed", onChange);
      pending.current?.abort();
    };
  }, [reload]);
  return { catalog, openCatalog: () => { if (!catalog && !pending.current) reload(); } };
}

export function ComposerLocationMenu({ label, value, title, icon, disabled, onOpen, children }: {
  label: string;
  value: string;
  title?: string;
  icon: "local" | "cloud" | "server" | "branch" | "folder";
  disabled?: boolean;
  onOpen?: () => void;
  children: (close: () => void) => ReactNode;
}) {
  const [anchor, setAnchor] = useState<{ left: number; top: number; bottom: number; viewport: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  if (disabled && anchor) setAnchor(null);
  const close = useCallback(() => setAnchor(null), []);
  const open = anchor !== null;
  useMenuNavigation(open, menuRef, close);
  // A loading/upgrade notice can move the composer while the popup is open.
  useLayoutEffect(() => {
    if (!anchor || !triggerRef.current) return;
    const { left, top, bottom } = triggerRef.current.getBoundingClientRect();
    if (left !== anchor.left || top !== anchor.top || bottom !== anchor.bottom) {
      setAnchor({ left, top, bottom, viewport: window.innerHeight });
    }
  }, [anchor, children]);
  useEffect(() => {
    if (!open) return;
    const search = menuRef.current?.querySelector<HTMLInputElement>(".workspace-search input");
    if (search) search.focus({ preventScroll: true });
    else if (!menuRef.current?.contains(document.activeElement)) menuRef.current?.focus({ preventScroll: true });
    const onOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (menuRef.current?.contains(event.target) || triggerRef.current?.contains(event.target)) return;
      if (event.target instanceof Element && event.target.closest("[data-composer-submenu]")?.getAttribute("data-composer-submenu") === menuId) return;
      close();
    };
    document.addEventListener("pointerdown", onOutside);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onOutside);
      window.removeEventListener("resize", close);
    };
  }, [open, close, menuId]);
  const toggle = (button: HTMLButtonElement) => {
    if (anchor) return close();
    button.focus({ preventScroll: true });
    const { left, top, bottom } = button.getBoundingClientRect();
    onOpen?.();
    setAnchor({ left, top, bottom, viewport: window.innerHeight });
  };
  // Use the space above the editor when it can show several rows. Tall menus scroll in that space.
  const above = anchor && (anchor.top >= 200 || anchor.top >= anchor.viewport - anchor.bottom);
  return <>
    <button ref={triggerRef} disabled={disabled} type="button" className="chat-project-context composer-location-chip"
      aria-label={`${label}: ${value}`} title={title ?? value} aria-haspopup="menu" aria-expanded={anchor !== null} aria-controls={anchor ? menuId : undefined}
      onClick={(event) => toggle(event.currentTarget)}
      onKeyDown={(event) => {
        if (!anchor && !isImeComposing(event) && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
          event.preventDefault();
          toggle(event.currentTarget);
        }
      }}>
      <AtelierIcon kind={icon === "branch" ? "git" : icon} size={14} open={Boolean(anchor)} />
      <span>{icon === "cloud" && value.includes("/")
        ? <><span className="workspace-owner">{value.split("/")[0]}/</span>{value.split("/")[1]}</> : value}</span>
      <AtelierIcon kind="down" size={11} />
    </button>
    {anchor && createPortal(
      <div ref={menuRef} id={menuId} className="native-popover app-menu composer-work-location-menu workspace-picker" role="menu"
        aria-label={label} tabIndex={-1}
        style={{
          left: `clamp(8px, ${anchor.left}px, calc(100vw - var(--composer-location-menu-width) - 8px))`,
          ...(above ? { bottom: anchor.viewport - anchor.top + 4 } : { top: anchor.bottom + 4 }),
          maxHeight: `min(360px, ${Math.max(0, (above ? anchor.top : anchor.viewport - anchor.bottom) - 12)}px)`,
        }}
        onFocus={(event) => {
          if (event.target instanceof HTMLButtonElement) event.target.scrollIntoView({ block: "nearest" });
        }}>
        {children(close)}
      </div>, document.body,
    )}
  </>;
}

/** The repo identifies a GitHub repository, named folder or scratch workspace. An empty branch uses the repository default. */
export interface RemoteTarget { server: CloudServer; repo: string; branch: string }

export interface ComposerGitPage {
  host: HTMLDivElement;
  view: "branches" | "worktrees";
  back: () => void;
  close: () => void;
}
export type OpenComposerGitPage = (page: ComposerGitPage, cwd: string) => (() => void) | undefined;

export interface LocalLocationPicker {
  cwd: string;
  projects: string[];
  changeProject?: (path: string) => void;
  selectProject?: () => void;
  noProject?: boolean;
  selectNoProject?: () => void;
  branch?: string | null;
  openBranches?: OpenComposerGitPage;
}

export interface CloudLocationPicker extends LocalLocationPicker {
  catalog: CloudServerCatalog | null | undefined;
  openCatalog: () => void;
  choose: (target: RemoteTarget | null) => void;
  manageServers: () => void;
}

export function ComposerLocalLocation(picker: LocalLocationPicker) {
  const { t } = useI18n();
  const project = picker.noProject ? t("chat.locationNoProject") : getProjectDisplayName(picker.cwd, picker.projects);
  return <>
    <ComposerLocationMenu label={t("workspace.project")} icon="folder" value={project}>
      {(close) => <LocalProjectChoices picker={picker} close={close} />}
    </ComposerLocationMenu>
    {!picker.noProject && <ComposerLocationMenu label={t("chat.workLocationBranch")} icon="branch"
      value={picker.branch || t("chat.workLocationBranch")} disabled={!picker.openBranches}>
      {(close) => <LocalBranchChoices picker={picker} close={close} />}
    </ComposerLocationMenu>}
  </>;
}

export function ComposerWorkLocation({ selected, disabled, ...picker }: CloudLocationPicker & { selected: RemoteTarget | null; disabled?: boolean }) {
  const { t } = useI18n();
  const tr = useWorkLocationText();
  const workspaces = useRemoteWorkspaces();
  const available = picker.catalog?.servers.some((item) => item.id === selected?.server.id && item.enabled);
  const usb = selected?.server.transport === "usb";
  const kind = workerWorkspaceKind(selected?.repo);
  const project = selected ? kind === "folder"
    ? workspaces.find((item) => item.serverId === selected.server.id && item.repo === selected.repo)?.name ?? tr("remoteFolder")
    : kind === "scratch" ? t("chat.locationNoProject") : selected.repo || t("chat.cloudRepoChoose")
    : picker.noProject ? t("chat.locationNoProject") : getProjectDisplayName(picker.cwd, picker.projects);
  return <>
    <ComposerLocationMenu label={t("chat.workLocation")} value={selected ? tr(usb ? "usb" : "network") : t("chat.locationLocal")}
      title={selected?.server.name} icon={selected ? usb ? "cloud" : "server" : "local"} disabled={disabled} onOpen={picker.openCatalog}>
      {(close) => <WorkLocationChoices picker={picker} selected={selected} close={close} />}
    </ComposerLocationMenu>
    <ComposerLocationMenu label={t("workspace.project")} icon={selected && !kind ? "cloud" : "folder"}
      value={project} disabled={disabled}>
      {(close) => <WorkProjectChoices picker={picker} selected={selected} workspaces={workspaces} close={close} />}
    </ComposerLocationMenu>
    {(selected ? Boolean(selected.repo && !kind) : !picker.noProject) && <ComposerLocationMenu label={t("chat.workLocationBranch")} icon="branch"
      value={selected ? selected.branch || t("chat.locationRepoDefault") : picker.branch || t("chat.workLocationBranch")}
      disabled={disabled || (selected ? !available : !picker.openBranches)}>
      {(close) => selected ? <RemoteBranchChoices target={selected} select={(branch) => {
        rememberRemoteProject(selected.server.id, selected.repo, branch);
        close(); picker.choose({ ...selected, branch });
      }} /> : <LocalBranchChoices picker={picker} close={close} />}
    </ComposerLocationMenu>}
  </>;
}
