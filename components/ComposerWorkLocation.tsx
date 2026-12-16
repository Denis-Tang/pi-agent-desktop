"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { useMenuNavigation } from "@/hooks/useMenuNavigation";
import { isImeComposing } from "@/lib/ime";
import { getProjectDisplayName } from "@/lib/project-display";
import { AtelierIcon } from "./AtelierIcon";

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

interface CloudStatus {
  online: boolean;
  worker: boolean;
  vpn: boolean;
  debian: boolean;
  docker: boolean;
}

function isCloudStatus(value: unknown): value is CloudStatus {
  return typeof value === "object" && value !== null
    && "online" in value && typeof value.online === "boolean"
    && "worker" in value && typeof value.worker === "boolean"
    && "vpn" in value && typeof value.vpn === "boolean"
    && "debian" in value && typeof value.debian === "boolean"
    && "docker" in value && typeof value.docker === "boolean";
}

export async function getCloudJSON(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(path, {
    method: "GET", headers: { "X-Pi-Cloud": "status" }, cache: "no-store",
    // Let the 35 s server probe and 20 s GitHub calls finish, unless the menu closes first.
    signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
  });
  // 503 means there is no current status, not that the server is confirmed offline.
  return response.ok ? await response.json() : null;
}

function WorkLocationIcon({ kind, active }: { kind: "local" | "server" | "cloud" | "branch" | "folder" | "check"; active?: boolean }) {
  return <AtelierIcon kind={kind === "branch" ? "git" : kind} active={active} open={kind === "folder" && active} size={kind === "check" ? 14 : 16} />;
}

export function ComposerLocationMenu({ label, value, icon, autoFocus, disabled, workspace, children }: {
  label: string;
  value: string;
  icon: "local" | "server" | "cloud" | "branch";
  autoFocus?: boolean;
  disabled?: boolean;
  workspace?: boolean;
  children: (close: () => void, trigger: HTMLButtonElement) => ReactNode;
}) {
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const close = () => setAnchor(null);
  useMenuNavigation(anchor !== null, menuRef, close);
  useEffect(() => {
    if (!anchor) return;
    if (!menuRef.current?.contains(document.activeElement)) menuRef.current?.focus({ preventScroll: true });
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
  }, [anchor]);
  const toggle = (button: HTMLButtonElement) => {
    if (anchor) return close();
    button.focus({ preventScroll: true });
    const { left, top } = button.getBoundingClientRect();
    setAnchor({ left, top });
  };

  return (
    <>
      <button ref={triggerRef} autoFocus={autoFocus} disabled={disabled} type="button" className="chat-project-context composer-location-chip"
        aria-label={`${label}: ${value}`} title={value} aria-haspopup="menu"
        aria-expanded={anchor !== null} aria-controls={anchor ? menuId : undefined}
        onClick={(event) => toggle(event.currentTarget)}
        onKeyDown={(event) => {
          if (!anchor && !isImeComposing(event) && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            toggle(event.currentTarget);
          }
        }}>
        <AtelierIcon kind={icon === "branch" ? "git" : icon} size={14} open={Boolean(anchor)} /> <span>{value}</span> <AtelierIcon kind="down" size={11} />
      </button>
      {anchor && createPortal(
        <div ref={menuRef} id={menuId} className={`native-popover app-menu composer-work-location-menu${workspace ? " workspace-picker" : ""}`} role="menu"
          aria-label={label} tabIndex={-1}
          style={{
            left: `clamp(8px, ${anchor.left}px, calc(100vw - var(--composer-location-menu-width) - 8px))`,
            ...(anchor.top >= 120 ? { bottom: `calc(100% - ${anchor.top - 4}px)`, maxHeight: anchor.top - 12 }
              : { top: anchor.top + (triggerRef.current?.offsetHeight ?? 28) + 4 }),
          }}
          onFocus={(event) => {
            if (event.target instanceof HTMLButtonElement) event.target.scrollIntoView({ block: "nearest" });
          }}>
          {children(close, triggerRef.current!)}
        </div>,
        document.body,
      )}
    </>
  );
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
  manageServers: () => void;
}

function GithubRows({ repo, active, select }: { repo: string | null; active?: string; select: (value: string) => void }) {
  const { t } = useI18n();
  const [rows, setRows] = useState<string[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    const url = repo ? `/api/cloud/branches?repo=${encodeURIComponent(repo)}` : "/api/cloud/repos";
    void getCloudJSON(url, controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      const result = data as { repos?: unknown; branches?: unknown; defaultBranch?: unknown } | null;
      const list = repo ? result?.branches : result?.repos;
      const first = result?.defaultBranch;
      if (!Array.isArray(list) || !list.every((s) => typeof s === "string" && s.trim())) return setRows(null);
      if (!repo) setRows([...new Set<string>(list)]);
      else setRows(typeof first === "string" && first.trim() ? [...new Set<string>([first, ...list])] : null);
    }).catch(() => { if (!controller.signal.aborted) setRows(null); });
    return () => controller.abort();
  }, [repo]);
  if (!rows?.length) return <div className="composer-location-note" role="status">{repo
    ? t(rows === undefined ? "chat.cloudBranchesLoading" : "chat.cloudBranchesUnavailable")
    : t(rows === undefined ? "chat.cloudRepoLoading" : rows === null ? "chat.cloudRepoUnavailable" : "chat.cloudRepoEmpty")}</div>;
  return rows.map((name, index) => <button key={name} type="button" role="menuitemradio" className="app-menu-option"
    aria-checked={name === active} title={name} onClick={() => select(name)}>
    <WorkLocationIcon kind={repo ? "branch" : "folder"} active={name === active} /><span className="app-menu-copy">{name}</span>
    {repo && !index && <small>{t("chat.cloudDefaultBranch")}</small>}
    {name === active && <WorkLocationIcon kind="check" />}{!repo && <AtelierIcon kind="right" size={10} />}
  </button>);
}

function LocationChoices({ picker, selected, close, trigger }: {
  picker: CloudLocationPicker; selected: RemoteTarget | null; close: () => void; trigger: HTMLButtonElement;
}) {
  const { t } = useI18n();
  const { catalog, cwd, projects, choose } = picker;
  const [remote, setRemote] = useState(Boolean(selected));
  const [device, setDevice] = useState(selected?.server.id);
  const [github, setGithub] = useState(Boolean(selected));
  const [repo, setRepo] = useState(selected?.repo ?? null);
  const rail = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const [gitView, setGitView] = useState<ComposerGitPage["view"] | null>(null);
  const release = useRef<(() => void) | undefined>(undefined);
  const leaveGit = () => {
    release.current?.();
    release.current = undefined;
    setGitView(null);
  };
  useEffect(() => () => release.current?.(), []);
  const openGit = (view: ComposerGitPage["view"]) => {
    if (!pane.current) return;
    release.current = picker.openBranches?.({ host: pane.current, view, back: leaveGit, close }, cwd);
    if (release.current) setGitView(view);
  };
  const servers = catalog?.servers.filter((item) => item.enabled);
  const server = servers?.find((item) => item.id === device);
  const active = server?.id === selected?.server.id ? selected : null;
  const back = () => {
    if (repo) setRepo(null);
    else if (github) setGithub(false);
    else setDevice(undefined);
  };
  const heading = repo ?? (github ? t("chat.cloudRepoChoose") : server?.name);
  useEffect(() => {
    const panel = pane.current;
    if (!panel) return;
    panel.scrollTop = 0;
    if (document.activeElement !== trigger && !rail.current?.contains(document.activeElement) && !panel.contains(document.activeElement)) {
      panel.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    }
  }, [remote, server?.id, github, repo, trigger, gitView]);
  return <>
    <div className="workspace-rail" ref={rail}>
      {[false, true].map((isRemote) => <button key={String(isRemote)} type="button" role="menuitemradio" aria-checked={remote === isRemote}
        className="app-menu-option" onClick={() => {
          leaveGit();
          setRemote(isRemote);
          if (isRemote) { picker.openCatalog(); setDevice(undefined); setGithub(false); setRepo(null); }
        }} onKeyDown={(event) => {
          if (event.key !== "ArrowRight" || isImeComposing(event)) return;
          event.preventDefault();
          event.currentTarget.click();
          requestAnimationFrame(() => pane.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus());
        }}>
        <WorkLocationIcon kind={isRemote ? "server" : "local"} active={remote === isRemote} />{t(isRemote ? "chat.locationRemote" : "chat.locationLocal")}
      </button>)}
    </div>
    <div key={remote ? "remote" : "local"} className="workspace-pane" ref={pane} onKeyDown={(event) => {
      if (isImeComposing(event)) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (remote && server) back();
        else rail.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
      }
    }}>
      {remote && server && <button type="button" className="app-menu-option workspace-heading" role="menuitem" title={heading} onClick={back}>
        <AtelierIcon kind="left" size={10} /><span className="app-menu-copy">{heading}</span>
      </button>}
      {gitView ? null : !remote ? <>
        {[...new Set([cwd, ...projects])].map((path) => <button key={path} type="button" className="app-menu-option" role="menuitemradio"
          aria-checked={!selected && path === cwd} disabled={path !== cwd && !picker.changeProject} title={path} onClick={() => {
            close(); choose(null); if (path !== cwd) picker.changeProject?.(path);
          }}><WorkLocationIcon kind="folder" active={!selected && path === cwd} /><span className="app-menu-copy">{getProjectDisplayName(path, projects)}</span>
          {!selected && path === cwd && <WorkLocationIcon kind="check" />}</button>)}
        {picker.selectProject && <button type="button" className="app-menu-option" role="menuitem" onClick={() => {
          close(); picker.selectProject?.();
        }}>{t("chat.switchProject")}…</button>}
        {!selected && picker.openBranches && <>
          <div className="composer-location-separator" />
          <button type="button" className="app-menu-option" role="menuitem" onClick={() => openGit("branches")}>
            <WorkLocationIcon kind="branch" /><span className="app-menu-copy">{t("chat.workLocationBranch")}</span><span>{picker.branch}</span><AtelierIcon kind="right" size={10} />
          </button>
          <button type="button" className="app-menu-option" role="menuitem" onClick={() => openGit("worktrees")}>
            <AtelierIcon kind="layers" /><span className="app-menu-copy">{t("chat.locationWorktree")}</span><AtelierIcon kind="right" size={10} />
          </button>
        </>}
      </> : !server ? <>
        {servers?.map((item) => <button key={item.id} type="button" role="menuitem" className="app-menu-option" onClick={() => {
          setDevice(item.id); setGithub(false); setRepo(null);
        }}><WorkLocationIcon kind="server" active={item.id === selected?.server.id} /><span className="app-menu-copy">{item.name}</span><AtelierIcon kind="right" size={10} /></button>)}
        {!catalog && <div className="composer-location-note" role="status">{t(catalog === null ? "chat.cloudServersUnavailable" : "chat.cloudServersLoading")}</div>}
        <div className="composer-location-separator" role="separator" />
        <button type="button" role="menuitem" className="app-menu-option" onClick={() => { close(); picker.manageServers(); }}>{t("chat.workLocationManageServers")}</button>
      </> : github ? <GithubRows key={repo ?? ""} repo={repo} active={repo ? active?.repo === repo ? active.branch : undefined : active?.repo}
        select={(value) => {
          if (!repo) return setRepo(value);
          close(); choose({ server, repo, branch: value });
        }} /> : <>
        <button type="button" role="menuitem" className="app-menu-option" onClick={() => setGithub(true)}>
          <WorkLocationIcon kind="cloud" /><span className="app-menu-copy"><span>{t("chat.workLocationGithub")}</span><small>{t("chat.workLocationGithubDescription")}</small></span>
        </button>
        <button type="button" role="menuitem" className="app-menu-option" disabled>
          <WorkLocationIcon kind="folder" /><span className="app-menu-copy"><span>{t("chat.workLocationFolder")}</span><small>{t("chat.workLocationFolderDescription")}</small></span>
        </button>
      </>}
    </div>
  </>;
}

export function ComposerWorkLocation({ selected, disabled, ...picker }: CloudLocationPicker & { selected: RemoteTarget | null; disabled?: boolean }) {
  const { t } = useI18n();
  const value = selected ? `${selected.server.name} · ${selected.repo} / ${selected.branch}` : getProjectDisplayName(picker.cwd, picker.projects);
  return <ComposerLocationMenu workspace label={t("chat.workLocation")} value={value} icon={selected ? "server" : "local"} disabled={disabled}>
    {(close, trigger) => <LocationChoices picker={picker} selected={selected} close={close} trigger={trigger} />}
  </ComposerLocationMenu>;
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

  const statusKey = status === undefined ? "chat.cloudChecking"
    : status === null ? "chat.cloudUnknown" : !status.online ? "chat.cloudOffline"
    : !status.worker ? "chat.cloudWorkerUnavailable" : !status.vpn ? "chat.cloudVpnUnverified" : "chat.cloudOnline";
  return <>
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
