"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { useMenuNavigation } from "@/hooks/useMenuNavigation";
import { cloudControllerIssueLabel, isCloudStatus, type CloudStatus } from "@/lib/cloud-status";
import { isImeComposing } from "@/lib/ime";
import { getProjectDisplayName } from "@/lib/project-display";
import { AtelierIcon } from "./AtelierIcon";
import { LocalBranchChoices, RemoteBranchChoices, WorkLocationChoices, WorkProjectChoices } from "./ComposerWorkLocationChoices";
import { getCloudJSON, localProjectKey, readCloudProjectChoices, rememberRemoteProject } from "./composer-cloud-projects";

export { getCloudJSON } from "./composer-cloud-projects";

export interface CloudServer {
  id: string;
  name: string;
  sshHost: string;
  enabled: boolean;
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
      && typeof server.sshHost === "string" && typeof server.enabled === "boolean");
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

export function ComposerLocationMenu({ label, value, icon, autoFocus, disabled, workspace, buttonRef, onOpen, onDismiss, children }: {
  label: string;
  value: string;
  icon: "local" | "server" | "cloud" | "branch" | "folder";
  autoFocus?: boolean;
  disabled?: boolean;
  workspace?: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  onOpen?: () => void;
  onDismiss?: () => void;
  children: (close: () => void, trigger: HTMLButtonElement) => ReactNode;
}) {
  const [anchor, setAnchor] = useState<{ left: number; top: number; bottom: number; viewport: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  if (disabled && anchor) setAnchor(null);
  const close = useCallback(() => {
    setAnchor(null);
    onDismiss?.();
  }, [onDismiss]);
  useMenuNavigation(anchor !== null, menuRef, close);
  useEffect(() => {
    if (!anchor) return;
    const search = menuRef.current?.querySelector<HTMLInputElement>(".workspace-search input");
    if (search) search.focus({ preventScroll: true });
    else if (!menuRef.current?.contains(document.activeElement)) menuRef.current?.focus({ preventScroll: true });
    const onOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (menuRef.current?.contains(event.target) || triggerRef.current?.contains(event.target)) return;
      close();
    };
    document.addEventListener("pointerdown", onOutside);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onOutside);
      window.removeEventListener("resize", close);
    };
  }, [anchor, close]);
  const toggle = (button: HTMLButtonElement) => {
    if (anchor) return close();
    button.focus({ preventScroll: true });
    const { left, top, bottom } = button.getBoundingClientRect();
    onOpen?.();
    setAnchor({ left, top, bottom, viewport: window.innerHeight });
  };
  const above = anchor && (anchor.top >= 292 || anchor.top >= anchor.viewport - anchor.bottom);
  return <>
    <button ref={(button) => {
      triggerRef.current = button;
      if (typeof buttonRef === "function") buttonRef(button);
      else if (buttonRef) buttonRef.current = button;
    }} autoFocus={autoFocus} disabled={disabled} type="button" className="chat-project-context composer-location-chip"
      aria-label={`${label}: ${value}`} title={value} aria-haspopup="menu" aria-expanded={anchor !== null} aria-controls={anchor ? menuId : undefined}
      onClick={(event) => toggle(event.currentTarget)}
      onKeyDown={(event) => {
        if (!anchor && !isImeComposing(event) && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
          event.preventDefault();
          toggle(event.currentTarget);
        }
      }}>
      <AtelierIcon kind={icon === "branch" ? "git" : icon} size={14} open={Boolean(anchor)} />
      <span>{workspace && icon === "cloud" && value.includes("/")
        ? <><span className="workspace-owner">{value.split("/")[0]}/</span>{value.split("/")[1]}</> : value}</span>
      <AtelierIcon kind="down" size={11} />
    </button>
    {anchor && createPortal(
      <div ref={menuRef} id={menuId} className={`native-popover app-menu composer-work-location-menu${workspace ? " workspace-picker" : ""}`} role="menu"
        aria-label={label} tabIndex={-1}
        style={{
          left: `clamp(8px, ${anchor.left}px, calc(100vw - var(--composer-location-menu-width) - 8px))`,
          ...(above ? { bottom: anchor.viewport - anchor.top + 4 } : { top: anchor.bottom + 4 }),
          maxHeight: `min(360px, ${Math.max(0, (above ? anchor.top : anchor.viewport - anchor.bottom) - 12)}px)`,
        }}
        onFocus={(event) => {
          if (event.target instanceof HTMLButtonElement) event.target.scrollIntoView({ block: "nearest" });
        }}>
        {children(close, triggerRef.current!)}
      </div>, document.body,
    )}
  </>;
}

export interface RemoteTarget { server: CloudServer; repo: string; branch: string }

export interface ComposerGitPage {
  host: HTMLDivElement;
  view: "branches" | "worktrees";
  back: () => void;
  close: () => void;
}
export type OpenComposerGitPage = (page: ComposerGitPage, cwd: string) => (() => void) | undefined;

export interface CloudLocationPicker {
  cwd: string;
  projects: string[];
  changeProject?: (path: string) => void;
  selectProject?: () => void;
  branch?: string | null;
  openBranches?: OpenComposerGitPage;
  catalog: CloudServerCatalog | null | undefined;
  openCatalog: () => void;
  choose: (target: RemoteTarget | null) => void;
  openWorker?: () => void;
  manageServers: () => void;
}

export function ComposerWorkLocation({ selected, disabled, ...picker }: CloudLocationPicker & { selected: RemoteTarget | null; disabled?: boolean }) {
  const { t } = useI18n();
  const projectButton = useRef<HTMLButtonElement>(null);
  const [handoff, setHandoff] = useState<{ server: CloudServer; repo?: string } | null>(null);
  const clearHandoff = useCallback(() => setHandoff(null), []);
  const cwdKey = localProjectKey(picker.cwd);
  const registered = picker.projects.some((path) => localProjectKey(path) === cwdKey);
  const server = handoff?.server ?? selected?.server;
  const available = picker.catalog?.servers.some((item) => item.id === selected?.server.id && item.enabled);
  useEffect(() => {
    if (handoff) projectButton.current?.click();
  }, [handoff]);
  return <>
    <ComposerLocationMenu workspace label={t("chat.workLocation")} value={selected?.server.name ?? t("chat.locationLocal")}
      icon={selected ? "server" : "local"} disabled={disabled} onOpen={picker.openCatalog}>
      {(close) => <WorkLocationChoices picker={picker} selected={selected} close={close}
        selectLocal={() => { close(); picker.choose(null); }} selectServer={(device) => {
          close();
          if (device.id === selected?.server.id) return;
          const boundRepo = registered ? new Map(readCloudProjectChoices().bindings).get(cwdKey) : undefined;
          setHandoff({ server: device, repo: selected?.repo ?? boundRepo });
        }} />}
    </ComposerLocationMenu>
    <ComposerLocationMenu workspace label={t("workspace.project")} icon={selected ? "cloud" : "folder"} buttonRef={projectButton}
      value={selected?.repo ?? getProjectDisplayName(picker.cwd, picker.projects)} disabled={disabled} onDismiss={clearHandoff}>
      {(close) => <WorkProjectChoices picker={picker} server={server} selected={selected} initialRepo={handoff?.repo} registered={registered} close={close} />}
    </ComposerLocationMenu>
    <ComposerLocationMenu workspace label={t("chat.workLocationBranch")} icon="branch"
      value={selected?.branch || picker.branch || t("chat.workLocationBranch")} disabled={disabled || (selected ? !available : !picker.openBranches)}>
      {(close) => selected ? <RemoteBranchChoices target={selected} select={(branch) => {
        rememberRemoteProject(selected.repo, branch);
        close(); picker.choose({ ...selected, branch });
      }} /> : <LocalBranchChoices picker={picker} close={close} />}
    </ComposerLocationMenu>
  </>;
}

const debianReady = (status: CloudStatus | null | undefined) => Boolean(status?.online && status.worker && status.vpn && status.debian);

export function CloudEnvironmentMenu({ serverId, debianSupported, debianSelected, onDebianChange, disabled }: {
  serverId?: string;
  debianSupported: boolean;
  debianSelected: boolean;
  onDebianChange: (selected: boolean) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const recheckSelection = useCallback((status: CloudStatus | null) => {
    if (!debianSupported || !debianReady(status)) onDebianChange(false);
  }, [debianSupported, onDebianChange]);
  return <ComposerLocationMenu label={t("chat.cloudEnvironment")} icon="cloud" disabled={!serverId || disabled}
    value={debianSelected ? "Debian" : t("chat.cloudEnvironment")}>
    {(close) => !disabled && serverId && <CloudStatusRows serverId={serverId} debianSupported={debianSupported}
      debianSelected={debianSelected} onStatus={recheckSelection} choose={() => { onDebianChange(true); close(); }} />}
  </ComposerLocationMenu>;
}

function CloudStatusRows({ serverId, debianSupported, debianSelected, onStatus, choose }: {
  serverId: string;
  debianSupported: boolean;
  debianSelected: boolean;
  onStatus: (status: CloudStatus | null) => void;
  choose: () => void;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<CloudStatus | null>();
  useEffect(() => {
    const controller = new AbortController();
    const apply = (data: unknown) => {
      if (controller.signal.aborted) return;
      const next = isCloudStatus(data) ? data : null;
      setStatus(next);
      onStatus(next);
    };
    void getCloudJSON(`/api/cloud/status?server=${encodeURIComponent(serverId)}`, controller.signal).then(apply).catch(() => apply(null));
    return () => controller.abort();
  }, [serverId, onStatus]);

  const statusKey = cloudControllerIssueLabel(status?.controllerIssue) ?? (status === undefined ? "chat.cloudChecking"
    : status === null ? "chat.cloudUnknown" : !status.online ? "chat.cloudOffline"
    : !status.worker ? "chat.cloudWorkerUnavailable" : !status.vpn ? "chat.cloudVpnUnverified" : "chat.cloudOnline");
  return <>
    <div className="composer-location-note">{t("chat.cloudTrustWarning")}</div>
    <div className="composer-location-note" role="status">{t(statusKey)}</div>
    <button type="button" role="menuitemradio" aria-checked={debianSelected && debianSupported && debianReady(status)}
      className="app-menu-option" disabled={!debianSupported || !debianReady(status)} onClick={choose}>
      <span className="app-menu-copy">Debian</span>
      {!debianSupported ? <small>{t("chat.cloudDebianHonorOnly")}</small> : status?.online && status.worker && status.vpn
        ? <small>{t(debianReady(status) ? "chat.cloudRuntimeReady" : "chat.cloudRuntimeUnavailable")}</small> : null}
    </button>
    <button type="button" role="menuitemradio" aria-checked={false} className="app-menu-option" disabled>
      <span className="app-menu-copy">Docker</span><small>{t("chat.cloudRuntimeUnavailable")}</small>
    </button>
  </>;
}
