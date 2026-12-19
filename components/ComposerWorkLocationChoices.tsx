"use client";

import { useEffect, useEffectEvent, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { useMenuNavigation } from "@/hooks/useMenuNavigation";
import { isImeComposing } from "@/lib/ime";
import { getProjectDisplayName } from "@/lib/project-display";
import { AtelierIcon } from "./AtelierIcon";
import {
  bindRemoteProject, cachedGithubPage, getGithubPage, localProjectKey, readCloudProjectChoices,
  rememberRemoteProject, type GithubPage,
} from "./composer-cloud-projects";
import type { CloudLocationPicker, ComposerGitPage, RemoteTarget } from "./ComposerWorkLocation";

export function WorkLocationIcon({ kind, active }: { kind: "local" | "server" | "cloud" | "branch" | "folder"; active?: boolean }) {
  return <AtelierIcon kind={kind === "branch" ? "git" : kind} active={active} open={kind === "folder" && active} size={16} />;
}

function submenuAnchor(trigger: HTMLButtonElement) {
  trigger.focus({ preventScroll: true });
  const parent = trigger.closest<HTMLElement>(".composer-work-location-menu")!;
  const { left, right, bottom, width } = parent.getBoundingClientRect();
  // Flip to the left when needed. At narrow widths place the submenu over its parent.
  return { trigger, ownerId: parent.id, left: right + width <= window.innerWidth - 8 ? right
    : left - width >= 8 ? left - width : left,
    bottom: Math.max(8, Math.min(window.innerHeight - bottom, window.innerHeight - 288)) };
}

type SubmenuAnchor = ReturnType<typeof submenuAnchor>;

function WorkspaceSubmenu({ id, anchor, label, back, close, search, children }: {
  id: string;
  anchor: SubmenuAnchor;
  label: string;
  back: () => void;
  close: () => void;
  search?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const panel = useRef<HTMLDivElement>(null);
  const returnToParent = () => {
    back();
    anchor.trigger.focus({ preventScroll: true });
  };
  useMenuNavigation(true, panel, returnToParent);
  useEffect(() => {
    panel.current?.querySelector<HTMLInputElement>(".workspace-search input")?.focus({ preventScroll: true });
  }, []);
  return createPortal(<div ref={panel} id={id} role="menu" aria-label={label} tabIndex={-1}
    data-composer-submenu={anchor.ownerId} className="native-popover app-menu composer-work-location-menu workspace-picker composer-work-location-submenu"
    style={{ left: anchor.left, bottom: anchor.bottom, maxHeight: `calc(100dvh - ${anchor.bottom + 8}px)` }}
    onKeyDownCapture={(event) => {
      if (isImeComposing(event)) return;
      if (event.key === "Tab") {
        event.stopPropagation();
        window.setTimeout(close, 0);
      } else if (event.key === "ArrowLeft" && !(event.target instanceof HTMLInputElement)) {
        event.preventDefault();
        event.stopPropagation();
        returnToParent();
      }
    }}>
    <button type="button" role="menuitem" className="app-menu-option composer-location-submenu-back"
      aria-label={t("chat.locationMenuBack")} onClick={returnToParent}>
      <AtelierIcon kind="left" size={12} /><span className="app-menu-copy">{label}</span>
    </button>
    {search}
    <div className="workspace-pane">{children}</div>
  </div>, document.body);
}

function openWithArrow(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key === "ArrowRight" && !isImeComposing(event)) {
    event.preventDefault();
    event.currentTarget.click();
  }
}

export function WorkLocationChoices({ picker, selected, close }: {
  picker: CloudLocationPicker;
  selected: RemoteTarget | null;
  close: () => void;
}) {
  const { t } = useI18n();
  const [submenu, setSubmenu] = useState<SubmenuAnchor | null>(null);
  const submenuId = useId();
  const servers = picker.catalog?.servers.filter((item) => item.enabled) ?? [];
  const multiple = servers.length > 1;
  const selectServer = (server: (typeof servers)[number]) => {
    close();
    if (server.id !== selected?.server.id) picker.choose({ server, repo: "", branch: "" });
  };
  return <div className="workspace-pane composer-location-choices">
    <button type="button" role="menuitemradio" aria-checked={!selected} className="app-menu-option" onClick={() => {
      close(); picker.choose(null);
    }}>
      <WorkLocationIcon kind="local" active={!selected} />
      <span className="app-menu-copy">{t("chat.locationLocal")}<small>{t("chat.locationLocalDescription")}</small></span>
    </button>
    <button type="button" role={multiple ? "menuitem" : "menuitemradio"} className="app-menu-option"
      aria-current={multiple && selected ? true : undefined} aria-checked={multiple ? undefined : Boolean(selected)}
      aria-haspopup={multiple ? "menu" : undefined} aria-expanded={multiple ? Boolean(submenu) : undefined}
      aria-controls={multiple && submenu ? submenuId : undefined}
      disabled={!servers.length} onKeyDown={multiple ? openWithArrow : undefined}
      onClick={(event) => multiple ? setSubmenu(submenu ? null : submenuAnchor(event.currentTarget)) : selectServer(servers[0])}>
      <WorkLocationIcon kind="cloud" active={Boolean(selected)} />
      <span className="app-menu-copy">{t("chat.locationRemote")}<small>{t("chat.locationRemoteDescription")}</small></span>
      {multiple && <AtelierIcon kind="right" size={12} />}
    </button>
    {!servers.length && <div className="composer-location-note" role="status">{t(picker.catalog === undefined ? "chat.cloudServersLoading"
      : picker.catalog === null ? "chat.cloudServersUnavailable" : "chat.cloudNoServers")}</div>}
    {multiple && submenu && <WorkspaceSubmenu id={submenuId} anchor={submenu} label={t("chat.locationRemote")}
      back={() => setSubmenu(null)} close={close}>
      {servers.map((server) => <button key={server.id} type="button" role="menuitemradio" className="app-menu-option"
        aria-checked={server.id === selected?.server.id} onClick={() => selectServer(server)} title={server.name}>
        <WorkLocationIcon kind="server" active={server.id === selected?.server.id} /><span className="app-menu-copy">{server.name}</span>
      </button>)}
    </WorkspaceSubmenu>}
  </div>;
}

function GithubSearch({ label, value, onChange }: { label: string; value: string; onChange: (value: string, composing: boolean) => void }) {
  const composing = useRef(false);
  return <div className="workspace-search">
    <input type="search" aria-label={label} placeholder={label} autoComplete="off" value={value} maxLength={255}
      onCompositionStart={() => { composing.current = true; }} onCompositionEnd={(event) => { composing.current = false; onChange(event.currentTarget.value, false); }}
      onKeyDownCapture={(event) => {
        // Keep Home / End for editing; Enter moves to the first result instead of submitting.
        if (event.key === "Home" || event.key === "End") event.stopPropagation();
        if (event.key === "Enter" && !isImeComposing(event)) {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.closest(".workspace-picker")?.querySelector<HTMLButtonElement>(".workspace-pane button[role=menuitemradio]:not(:disabled)")?.focus();
        }
      }}
      onChange={(event) => { onChange(event.currentTarget.value, composing.current); }} />
  </div>;
}

function GithubResults({ repo, query, active, disabled, select }: {
  repo: string | null;
  query: string;
  active?: string;
  disabled?: boolean;
  select: (value: string) => void;
}) {
  const { t } = useI18n();
  const [pages, setPages] = useState<GithubPage[]>(() => {
    const first = cachedGithubPage(repo, query, 1);
    return first ? [first] : [];
  });
  const [request, setRequest] = useState(() => ({ page: 1, attempt: 0 }));
  const [failed, setFailed] = useState(false);
  const pending = !failed && request.page > pages.length;
  useEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void getGithubPage(repo, query, request.page, controller.signal).then((result) => {
        if (controller.signal.aborted) return;
        if (result) setPages((old) => [...old, result]);
        else setFailed(true);
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    }, query && request.page === 1 && request.attempt === 0 ? 220 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [pending, query, repo, request]);
  const defaultBranch = pages[0]?.defaultBranch;
  const rows = [...new Set(pages.flatMap((page) => page.rows))];
  const isActive = (name: string) => repo ? name === active : name.toLowerCase() === active?.toLowerCase();
  const retryOrLoad = () => {
    setFailed(false);
    setRequest({ page: pages.length + 1, attempt: failed ? request.attempt + 1 : 0 });
  };
  return <>
    {rows.map((name) => <button key={name} type="button" role="menuitemradio" className="app-menu-option"
      aria-checked={isActive(name)} title={name} disabled={disabled} onClick={() => select(name)}>
      <WorkLocationIcon kind={repo ? "branch" : "cloud"} active={isActive(name)} /><span className="app-menu-copy">{name}</span>
      {name === defaultBranch && <small>{t("chat.cloudDefaultBranch")}</small>}
      {!repo && isActive(name) && <AtelierIcon kind="check" className="composer-location-check" size={14} />}
    </button>)}
    {pending && <div className="composer-location-note" role="status">{t(repo ? "chat.cloudBranchesLoading" : "chat.cloudRepoLoading")}</div>}
    {failed ? <>
      <div className="composer-location-note" role="status">{t(repo ? "chat.cloudBranchesUnavailable" : "chat.cloudRepoUnavailable")}</div>
      <button type="button" role="menuitem" className="app-menu-option" onClick={retryOrLoad}>{t("chat.cloudRetryPicker")}</button>
    </> : pages.at(-1)?.hasMore ? <button type="button" role="menuitem" className="app-menu-option" onClick={retryOrLoad} disabled={pending || disabled}>{t("i18n.loadMore")}</button>
      : !pending && !rows.length && <div className="composer-location-note" role="status">{t(repo ? "chat.cloudNoBranches" : "chat.cloudRepoEmpty")}</div>}
  </>;
}

function useGithubQuery() {
  const [value, setValue] = useState("");
  const [query, setQuery] = useState("");
  return {
    value, query,
    update: (next: string, composing: boolean) => { setValue(next); if (!composing) setQuery(next.trim()); },
  };
}

export function RemoteBranchChoices({ target, select }: { target: RemoteTarget; select: (branch: string) => void }) {
  const { t } = useI18n();
  const { value, query, update } = useGithubQuery();
  return <>
    <GithubSearch label={t("chat.cloudBranchSearch")} value={value} onChange={update} />
    <button type="button" role="menuitemradio" aria-checked={!target.branch} className="app-menu-option" onClick={() => select("")}>
      <WorkLocationIcon kind="branch" active={!target.branch} /><span className="app-menu-copy">{t("chat.locationRepoDefault")}</span>
    </button>
    <div className="composer-location-separator" role="separator" />
    <div className="workspace-pane" key={query}>
      <GithubResults repo={target.repo} query={query} active={target.branch} select={select} />
    </div>
  </>;
}

function GithubRepoSubmenu({ id, anchor, label, back, close, active, disabled, select }: {
  id: string;
  anchor: SubmenuAnchor;
  label: string;
  back: () => void;
  close: () => void;
  active?: string;
  disabled?: boolean;
  select: (repo: string) => void;
}) {
  const { t } = useI18n();
  const { value, query, update } = useGithubQuery();
  return <WorkspaceSubmenu id={id} anchor={anchor} label={label} back={back} close={close}
    search={<GithubSearch label={t("chat.cloudRepoSearch")} value={value} onChange={update} />}>
    {query && <GithubResults key={query} repo={null} query={query} active={active} disabled={disabled} select={select} />}
  </WorkspaceSubmenu>;
}

export function WorkProjectChoices({ picker, selected, close }: {
  picker: CloudLocationPicker;
  selected: RemoteTarget | null;
  close: () => void;
}) {
  return selected ? <RemoteProjectChoices picker={picker} target={selected} close={close} />
    : <LocalProjectChoices picker={picker} close={close} />;
}

function RemoteProjectChoices({ picker, target, close }: { picker: CloudLocationPicker; target: RemoteTarget; close: () => void }) {
  const { t } = useI18n();
  const [choices] = useState(readCloudProjectChoices);
  const [submenu, setSubmenu] = useState<SubmenuAnchor | null>(null);
  const submenuId = useId();
  const available = picker.catalog?.servers.some(({ id, enabled }) => id === target.server.id && enabled);
  const current = (repo: string) => repo.toLowerCase() === target.repo.toLowerCase();
  const chooseRepo = (repo: string) => {
    if (!available) return;
    const branch = current(repo) ? target.branch : "";
    rememberRemoteProject(repo, branch);
    close();
    picker.choose({ ...target, repo, branch });
  };
  const label = t("chat.locationGithubRepos");
  return <>
    <div className="workspace-pane">
      {!available && <div className="composer-location-note" role="status">{t("chat.cloudServerUnavailable")}</div>}
      <div className="composer-location-note workspace-section-label">{t("chat.cloudRecentRepos")}</div>
      {choices.recent.length ? choices.recent.map(({ repo }) => <button key={repo} type="button" role="menuitemradio" className="app-menu-option"
        aria-checked={current(repo)} title={repo} disabled={!available} onClick={() => chooseRepo(repo)}>
        <WorkLocationIcon kind="cloud" active={current(repo)} /><span className="app-menu-copy">{repo}</span>
        {current(repo) && <AtelierIcon kind="check" className="composer-location-check" size={14} />}
      </button>) : <div className="composer-location-note" role="status">{t("chat.cloudNoRecentRepos")}</div>}
    </div>
    <div className="composer-location-separator" role="separator" />
    <button type="button" role="menuitem" className="app-menu-option" disabled={!available} aria-haspopup="menu"
      aria-expanded={Boolean(submenu)} aria-controls={submenu ? submenuId : undefined} onKeyDown={openWithArrow}
      onClick={(event) => setSubmenu(submenu ? null : submenuAnchor(event.currentTarget))}>
      <WorkLocationIcon kind="cloud" /><span className="app-menu-copy">{label}</span><AtelierIcon kind="right" size={12} />
    </button>
    {submenu && <GithubRepoSubmenu id={submenuId} anchor={submenu} label={label} back={() => setSubmenu(null)}
      close={close} active={target.repo} disabled={!available} select={chooseRepo} />}
  </>;
}

function LocalProjectChoices({ picker, close }: { picker: CloudLocationPicker; close: () => void }) {
  const { t } = useI18n();
  const [choices, setChoices] = useState(readCloudProjectChoices);
  const [submenu, setSubmenu] = useState<SubmenuAnchor | null>(null);
  const submenuId = useId();
  const projectKey = localProjectKey(picker.cwd);
  const registered = !picker.noProject && picker.projects.some((path) => localProjectKey(path) === projectKey);
  const bound = registered ? new Map(choices.bindings).get(projectKey) : undefined;
  const paths = picker.noProject ? picker.projects.filter((path) => localProjectKey(path) !== projectKey) : [picker.cwd, ...picker.projects];
  const bindLabel = t(bound ? "chat.cloudChangeBinding" : "chat.cloudBindRepo");
  return <div className="workspace-pane">
    {[...new Map(paths.map((path) => [localProjectKey(path), path]))].map(([key, path]) => {
      const current = !picker.noProject && key === projectKey;
      return <button key={key} type="button" className="app-menu-option" role="menuitemradio"
        aria-checked={current} disabled={!current && !picker.changeProject} title={path} onClick={() => {
          close(); if (!current) picker.changeProject?.(path);
        }}><WorkLocationIcon kind="folder" active={current} /><span className="app-menu-copy">{getProjectDisplayName(path, picker.projects)}</span>
        {current && bound && <small title={bound}>{t("chat.cloudBoundRepo")}</small>}
      </button>;
    })}
    {picker.selectProject && <button type="button" className="app-menu-option" role="menuitem" onClick={() => { close(); picker.selectProject?.(); }}>{t("chat.switchProject")}…</button>}
    {registered && <>
      <div className="composer-location-separator" role="separator" />
      <button type="button" role="menuitem" className="app-menu-option" aria-haspopup="menu"
        aria-expanded={Boolean(submenu)} aria-controls={submenu ? submenuId : undefined} onKeyDown={openWithArrow}
        onClick={(event) => setSubmenu(submenu ? null : submenuAnchor(event.currentTarget))}>
        <WorkLocationIcon kind="cloud" /><span className="app-menu-copy">{bindLabel}</span><AtelierIcon kind="right" size={12} />
      </button>
      {bound && <button type="button" role="menuitem" className="app-menu-option"
        onClick={() => setChoices(bindRemoteProject(projectKey, null))}>{t("chat.cloudUnbindRepo")}</button>}
      {submenu && <GithubRepoSubmenu id={submenuId} anchor={submenu} label={bindLabel} back={() => setSubmenu(null)}
        close={close} active={bound} select={(repo) => { bindRemoteProject(projectKey, repo); close(); }} />}
    </>}
    {(picker.selectNoProject || picker.noProject) && <>
      <div className="composer-location-separator" role="separator" />
      <button type="button" role="menuitemradio" aria-checked={Boolean(picker.noProject)} className="app-menu-option" onClick={() => {
        close(); if (!picker.noProject) picker.selectNoProject?.();
      }}>
        <AtelierIcon kind="close" size={16} /><span className="app-menu-copy">{t("chat.locationNoProject")}</span>
      </button>
    </>}
  </div>;
}

export function LocalBranchChoices({ picker, close }: { picker: CloudLocationPicker; close: () => void }) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const release = useRef<(() => void) | undefined>(undefined);
  const [view, setView] = useState<ComposerGitPage["view"]>("branches");
  const openBranches = useEffectEvent((currentView: ComposerGitPage["view"]) => {
    if (host.current) release.current = picker.openBranches?.({ host: host.current, view: currentView,
      back: currentView === "worktrees" ? () => setView("branches") : close, close }, picker.cwd);
  });
  useEffect(() => {
    openBranches(view);
    return () => { release.current?.(); release.current = undefined; };
  }, [view]);
  return <div className="workspace-pane">
    {view === "branches" && <button type="button" className="app-menu-option" role="menuitem" onClick={() => setView("worktrees")}>
      <AtelierIcon kind="layers" size={16} /><span className="app-menu-copy">{t("chat.locationWorktree")}</span><AtelierIcon kind="right" size={10} />
    </button>}
    <div ref={host} />
  </div>;
}
