"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { isImeComposing } from "@/lib/ime";
import { getProjectDisplayName } from "@/lib/project-display";
import { AtelierIcon } from "./AtelierIcon";
import {
  bindRemoteProject, cachedGithubPage, getGithubPage, localProjectKey, readCloudProjectChoices,
  rememberRemoteProject, resolveRemoteBranch, type GithubPage,
} from "./composer-cloud-projects";
import type { CloudLocationPicker, CloudServer, ComposerGitPage, RemoteTarget } from "./ComposerWorkLocation";
import { useWorkerTaskText } from "./worker-task-text";

export function WorkLocationIcon({ kind, active }: { kind: "local" | "server" | "cloud" | "branch" | "folder"; active?: boolean }) {
  return <AtelierIcon kind={kind === "branch" ? "git" : kind} active={active} open={kind === "folder" && active} size={16} />;
}

export function WorkLocationChoices({ picker, selected, selectLocal, selectServer, close }: {
  picker: CloudLocationPicker;
  selected: RemoteTarget | null;
  selectLocal: () => void;
  selectServer: (server: CloudServer) => void;
  close: () => void;
}) {
  const { t } = useI18n();
  const tr = useWorkerTaskText();
  const servers = picker.catalog?.servers.filter((item) => item.enabled);
  return <div className="workspace-pane">
    <button type="button" role="menuitemradio" aria-checked={!selected} className="app-menu-option" onClick={selectLocal}>
      <WorkLocationIcon kind="local" active={!selected} /><span className="app-menu-copy">{t("chat.locationLocal")}</span>
    </button>
    {picker.openWorker && <button type="button" role="menuitem" className="app-menu-option" onClick={() => { close(); picker.openWorker?.(); }}>
      <WorkLocationIcon kind="cloud" /><span className="app-menu-copy">{tr("workerTask.entry")}</span>
    </button>}
    <div className="composer-location-separator" role="separator" />
    {servers?.map((server) => <button key={server.id} type="button" role="menuitemradio" className="app-menu-option"
      aria-checked={server.id === selected?.server.id} onClick={() => selectServer(server)} title={server.name}>
      <WorkLocationIcon kind="server" active={server.id === selected?.server.id} /><span className="app-menu-copy">{server.name}</span>
    </button>)}
    {!servers?.length && <div className="composer-location-note" role="status">{t(picker.catalog === undefined ? "chat.cloudServersLoading"
      : picker.catalog === null ? "chat.cloudServersUnavailable" : "chat.cloudNoServers")}</div>}
    <div className="composer-location-separator" role="separator" />
    <button type="button" role="menuitem" className="app-menu-option" onClick={() => { close(); picker.manageServers(); }}>{t("chat.workLocationManageServers")}</button>
    <button type="button" role="menuitem" className="app-menu-option" disabled title={t("chat.workLocationFolderDescription")}>
      <WorkLocationIcon kind="folder" /><span className="app-menu-copy">{t("chat.workLocationFolder")}</span>
    </button>
  </div>;
}

function GithubSearch({ label, value, onChange, focusOnMount }: { label: string; value: string; onChange: (value: string, composing: boolean) => void; focusOnMount?: boolean }) {
  const composing = useRef(false);
  return <div className="workspace-search">
    <input type="search" aria-label={label} placeholder={label} autoComplete="off" autoFocus={focusOnMount} value={value} maxLength={256}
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

function GithubResults({ repo, query, active, disabled, select, showDefault }: {
  repo: string | null;
  query: string;
  active?: string;
  disabled?: boolean;
  select: (value: string) => void;
  showDefault?: boolean;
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
  const list = pages.flatMap((page) => page.rows);
  const rows = [...new Set(defaultBranch && (showDefault || list.includes(defaultBranch)) ? [defaultBranch, ...list] : list)];
  const isActive = (name: string) => repo ? name === active : name.toLowerCase() === active?.toLowerCase();
  const retryOrLoad = () => {
    setFailed(false);
    setRequest({ page: pages.length + 1, attempt: failed ? request.attempt + 1 : 0 });
  };
  return <>
    {rows.map((name) => <button key={name} type="button" role="menuitemradio" className="app-menu-option"
      aria-checked={isActive(name)} title={name} disabled={disabled} onClick={() => select(name)}>
      <WorkLocationIcon kind={repo ? "branch" : "folder"} active={isActive(name)} /><span className="app-menu-copy">{name}</span>
      {name === defaultBranch && <small>{t("chat.cloudDefaultBranch")}</small>}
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
    <GithubSearch label={t("chat.cloudBranchSearch")} value={value} onChange={(next, composing) => update(next, composing)} />
    <div className="workspace-pane" key={query}>
      <GithubResults repo={target.repo} query={query} active={target.branch} showDefault={!query} select={select} />
    </div>
  </>;
}

export function WorkProjectChoices({ picker, server, selected, initialRepo, registered, close }: {
  picker: CloudLocationPicker;
  server?: CloudServer;
  selected: RemoteTarget | null;
  initialRepo?: string;
  registered: boolean;
  close: () => void;
}) {
  const { t } = useI18n();
  const [choices, setChoices] = useState(readCloudProjectChoices);
  const [bindingMode, setBindingMode] = useState(false);
  const [pendingRepo, setPendingRepo] = useState<string | null>(null);
  const [failedRepo, setFailedRepo] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const { value, query, update } = useGithubQuery();
  const projectKey = localProjectKey(picker.cwd);
  const bound = new Map(choices.bindings).get(projectKey);
  const showBound = registered ? bound : undefined;
  const unboundRecents = choices.recent.filter((item) => item.repo.toLowerCase() !== showBound?.toLowerCase());
  const available = server && picker.catalog?.servers.some((item) => item.id === server.id && item.enabled);
  const chooseRepo = async (repo: string) => {
    if (bindingMode) {
      setChoices(bindRemoteProject(projectKey, repo));
      close();
      return;
    }
    if (!server || !available || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPendingRepo(repo);
    setFailedRepo(null);
    const remembered = choices.recent.find((item) => item.repo.toLowerCase() === repo.toLowerCase())?.branch;
    try {
      const branch = await resolveRemoteBranch(repo, remembered, controller.signal);
      if (controller.signal.aborted) return;
      if (!branch) setFailedRepo(repo);
      else {
        rememberRemoteProject(repo, branch);
        close();
        picker.choose({ server, repo, branch });
      }
    } catch {
      if (!controller.signal.aborted) setFailedRepo(repo);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPendingRepo(null);
      }
    }
  };
  const startInitial = useEffectEvent((repo: string) => { void chooseRepo(repo); });
  useEffect(() => {
    if (initialRepo && available) startInitial(initialRepo);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [initialRepo, available]);
  const active = bindingMode ? showBound : selected?.repo;
  const repoRow = (repo: string, boundLabel = false) => <button key={repo} type="button" role="menuitemradio" className="app-menu-option"
    aria-checked={repo.toLowerCase() === active?.toLowerCase()} title={repo} disabled={Boolean(pendingRepo) || (!bindingMode && !available)} onClick={() => void chooseRepo(repo)}>
    <WorkLocationIcon kind="folder" active={repo.toLowerCase() === active?.toLowerCase()} /><span className="app-menu-copy">{repo}</span>
    {boundLabel && <small>{t("chat.cloudBoundRepo")}</small>}
  </button>;
  const heading = pendingRepo ? t("chat.cloudBranchesLoading") : failedRepo ? t("chat.cloudBranchesUnavailable") : undefined;
  return <>
    {(server || bindingMode) && <GithubSearch label={t("chat.cloudRepoSearch")} value={value} onChange={update} focusOnMount={bindingMode} />}
    <div className="workspace-pane" key={query}>
      {heading && <div className="composer-location-note" role="status">{heading}</div>}
      {failedRepo && <button type="button" role="menuitem" className="app-menu-option" disabled={!available} onClick={() => void chooseRepo(failedRepo)}>{t("chat.cloudRetryPicker")}</button>}
      {server && !available && <div className="composer-location-note" role="status">{t("chat.cloudServerUnavailable")}</div>}
      {server || bindingMode ? query ? <GithubResults repo={null} query={query} active={active}
        disabled={Boolean(pendingRepo) || (!bindingMode && !available)} select={(repo) => void chooseRepo(repo)} /> : <>
        {showBound && repoRow(showBound, true)}
        <div className="composer-location-note workspace-section-label">{t("chat.cloudRecentRepos")}</div>
        {unboundRecents.length ? unboundRecents.map(({ repo }) => repoRow(repo))
          : <div className="composer-location-note" role="status">{t("chat.cloudNoRecentRepos")}</div>}
      </> : <>
        {[...new Map([picker.cwd, ...picker.projects].map((path) => [localProjectKey(path), path])).values()].map((path) => {
          const current = localProjectKey(path) === projectKey;
          return <button key={path} type="button" className="app-menu-option" role="menuitemradio"
            aria-checked={current} disabled={!current && !picker.changeProject} title={path} onClick={() => {
              close(); if (!current) picker.changeProject?.(path);
            }}><WorkLocationIcon kind="folder" active={current} /><span className="app-menu-copy">{getProjectDisplayName(path, picker.projects)}</span>
            {current && showBound && <small title={showBound}>{t("chat.cloudBoundRepo")}</small>}
          </button>;
        })}
        {picker.selectProject && <button type="button" className="app-menu-option" role="menuitem" onClick={() => { close(); picker.selectProject?.(); }}>{t("chat.switchProject")}…</button>}
      </>}
      {registered && !bindingMode && <>
        <div className="composer-location-separator" role="separator" />
        <button type="button" role="menuitem" className="app-menu-option" disabled={Boolean(pendingRepo)} onClick={() => { update("", false); setBindingMode(true); }}>
          <WorkLocationIcon kind="cloud" /><span className="app-menu-copy">{t(showBound ? "chat.cloudChangeBinding" : "chat.cloudBindRepo")}</span>
        </button>
        {showBound && <button type="button" role="menuitem" className="app-menu-option" disabled={Boolean(pendingRepo)}
          onClick={() => setChoices(bindRemoteProject(projectKey, null))}>{t("chat.cloudUnbindRepo")}</button>}
      </>}
    </div>
  </>;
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
