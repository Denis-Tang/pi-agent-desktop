"use client";

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { SessionInfo } from "@/lib/types";
import { compareVersions, MIN_CHAT_WORKER_VERSION, supportsWorkerStreaming, workerSessionId, type WorkerSessionInfo } from "@/lib/worker-chat";
import { openStackedDialog } from "@/lib/stacked-dialog";
import { useI18n } from "@/hooks/useI18n";
import { MIN_PROJECT_WORKER_VERSION, MIN_PUBLISH_WORKER_VERSION, sameProject } from "@/lib/worker-projects";
import { AppSelect } from "./AppSelect";
import { AtelierIcon } from "./AtelierIcon";
import type { CloudLocationPicker } from "./ComposerWorkLocation";
import { localProjectKey, readCloudProjectChoices } from "./composer-cloud-projects";
import { ConnectionNote, connectionInfo } from "./ServerWorkerControls";
import { WorkerTaskDetail, useWorkerAction, type WorkerAction } from "./WorkerTaskDetail";
import { cachedWorkerTasks, isWorkerModel, rememberWorkerTasks, requestWorker, workerErrorDetail, workerMergeIntent, type WorkerError, type WorkerProbe, type WorkerStart, type WorkerTask } from "./worker-task-client";
import { WorkerProjectContext, type ProjectWorker, useWorkerTaskText, type WorkerTaskText } from "./worker-task-text";

interface WorkerEntry {
  worker?: WorkerSessionInfo;
  onWorkerSessionCreated?: (session: SessionInfo) => void;
}

export function startedWorkerSession(serverId: string, serverName: string, task: WorkerTask, prompt: string, version?: string): SessionInfo {
  const { id: taskId, repo, branch, base, model, state } = task;
  const now = new Date().toISOString();
  return {
    id: workerSessionId({ serverId, taskId }), source: "worker", transient: true,
    // Display only. GET /api/sessions supplies the actual project and mirror paths.
    cwd: `/pi-web/cloud/${serverId}/repos/${repo}`, path: "",
    created: now, modified: now, messageCount: 1, firstMessage: prompt.trim().replace(/\s+/g, " ").slice(0, 200),
    worker: {
      serverId, serverName, taskId, repo, branch, base, model, state, offline: false,
      ...(version && compareVersions(version, MIN_PROJECT_WORKER_VERSION) >= 0 ? { projectsCapable: true, setup: task.setup } : {}),
      ...(version && compareVersions(version, MIN_CHAT_WORKER_VERSION) < 0 ? { workerOutdated: true } : {}),
      ...(version ? { streamingCapable: supportsWorkerStreaming(version) } : {}),
    },
  };
}

export function WorkerTaskPanel({ picker, onBack, worker, onWorkerSessionCreated }: WorkerEntry & { picker: CloudLocationPicker; onBack?: () => void }) {
  const tr = useWorkerTaskText();
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [serverId, setServerId] = useState(worker?.serverId ?? "");
  const [repoHint] = useState(() => new Map(readCloudProjectChoices().bindings).get(localProjectKey(picker.cwd)) ?? "");
  const enabled = picker.catalog?.servers.filter((server) => server.enabled) ?? [];
  // Default to the first enabled device only on first entry, never silently
  // switch to another server after the selected device becomes unavailable.
  const selected = serverId || enabled[0]?.id || "";
  if (!serverId && selected) setServerId(selected);
  const available = enabled.find((server) => server.id === selected);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  return <section className="worker-task-panel" aria-labelledby={headingId}>
    <div className="worker-task-layout">
      <header className="worker-task-header">
        <div className="worker-task-actions">
          {onBack && <button type="button" className="worker-task-button" onClick={onBack}>{tr("workerTask.back")}</button>}
          <button type="button" className="worker-task-button" onClick={picker.manageServers}>{tr("workerTask.manage")}</button>
        </div>
        <h1 id={headingId} tabIndex={-1} ref={heading}><AtelierIcon kind="cloud" size={20} />{tr("workerTask.title")}</h1>
        <p>{tr("workerTask.description")}</p>
      </header>
      <div className="worker-task-field">
        <span>{tr("workerTask.server")}</span>
        <AppSelect aria-label={tr("workerTask.server")} value={available ? selected : ""} onValueChange={setServerId}
          placeholder={tr("workerTask.chooseServer")} disabled={!enabled.length} options={enabled.map(({ id, name }) => ({ value: id, label: name }))} />
      </div>
      {picker.catalog === undefined ? <p role="status">{tr("workerTask.loading")}</p>
        : picker.catalog === null ? <div role="alert" className="worker-task-error">{tr("workerTask.serversError")} <button type="button" className="worker-task-button" onClick={picker.openCatalog}>{tr("workerTask.retry")}</button></div>
          : !enabled.length ? <p>{tr("workerTask.serversEmpty")}</p> : null}
      {available && <WorkerServerView key={JSON.stringify([selected, picker.catalog?.revision, worker?.taskId])}
        worker={worker?.serverId === selected ? worker : undefined} onWorkerSessionCreated={onWorkerSessionCreated}
        serverId={selected} serverName={available.name} repoHint={repoHint} tr={tr} />}
    </div>
  </section>;
}

function WorkerServerView({ newOnly, resumeBranch, serverId, serverName, repoHint, tr, worker, onWorkerSessionCreated }: WorkerEntry & {
  newOnly?: boolean; resumeBranch?: string; serverId: string; serverName: string; repoHint: string; tr: WorkerTaskText;
}) {
  const [probe, setProbe] = useState<WorkerProbe>();
  const [probeError, setProbeError] = useState<WorkerError | null>(null);
  const [probeVersion, recheckProbe] = useState(0);
  const [list, setList] = useState<WorkerTask[]>();
  const [cached, setCached] = useState<WorkerTask[]>([]);
  const [listError, setListError] = useState<WorkerError | null>(null);
  const [listVersion, refreshList] = useState(0);
  const [loadingList, setLoadingList] = useState(true);
  const [selected, select] = useState<WorkerTask | null>(() => worker ? { ...worker, id: worker.taskId, output: "" } : null);
  const updatesDuringList = useRef(new Map<string, WorkerTask>());
  const action = useWorkerAction();
  const offline = listError !== null || probeError !== null;
  const connectionFailed = probeError?.transport || listError?.transport;
  const tasks = new Map((offline ? cached : []).map(task => [task.id, task]));
  for (const task of list ?? []) tasks.set(task.id, task);
  if (selected && !tasks.has(selected.id)) tasks.set(selected.id, selected);

  useEffect(() => {
    if (!offline) return;
    const controller = new AbortController();
    void cachedWorkerTasks(serverId, controller.signal).then(setCached).catch(() => {});
    return () => controller.abort();
  }, [offline, serverId]);

  useEffect(() => {
    const controller = new AbortController();
    void requestWorker(serverId, "probe", {}, controller.signal).then(result => {
      if (!controller.signal.aborted) { setProbe(result); setProbeError(null); }
    }).catch((error) => {
      if (!controller.signal.aborted) setProbeError(workerErrorDetail(error));
    });
    return () => controller.abort();
  }, [serverId, probeVersion]);

  useEffect(() => {
    if (newOnly) return;
    const controller = new AbortController();
    updatesDuringList.current.clear();
    void requestWorker(serverId, "list", {}, controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        // A list snapshot requested before start/status must not overwrite a
        // newer task from that action when the list responds out of order.
        const tasks = new Map(result.tasks.map((task) => [task.id, task]));
        for (const [id, task] of updatesDuringList.current) tasks.set(id, task);
        setList([...tasks.values()]);
        setListError(null);
        rememberWorkerTasks(serverId, [...tasks.values()]);
      }
    }).catch((error) => { if (!controller.signal.aborted) setListError(workerErrorDetail(error)); })
      .finally(() => { if (!controller.signal.aborted) setLoadingList(false); });
    return () => controller.abort();
  }, [serverId, listVersion, newOnly]);

  const updateTask = useCallback((task: WorkerTask) => {
    updatesDuringList.current.set(task.id, task);
    rememberWorkerTasks(serverId, [task]);
    setList((previous) => {
      if (!previous?.some((item) => item.id === task.id)) return [task, ...(previous ?? [])];
      return previous.map((item) => item.id === task.id ? task : item);
    });
  }, [serverId]);
  // Model authorization and GitHub CLI sign-in on the Worker are independent.
  const canUseModel = Boolean(probe?.installed && probe.authorized);
  const canPublish = Boolean(probe?.installed && probe.github);
  const models = [...new Set(probe?.models.filter(isWorkerModel))];
  return <>
    <div className="worker-task-connection">
      {connectionFailed ? <div role="alert" className="worker-task-error">{tr("workerTask.offlineView")}</div> : <div role="status">
        <strong>{probe?.installed ? tr("workerTask.ready") : probe ? tr("workerTask.notInstalled")
          : probeError === null ? tr("workerTask.checking") : null}</strong>
        {probe?.installed && <>
          <p>{tr(canPublish ? "workerTask.ghReady" : "workerTask.ghSignIn")}</p>
          {!canUseModel && <p>{tr("workerTask.modelSignIn")}</p>}
        </>}
      </div>}
      {probeError && !probeError.transport && <p role="alert" className="worker-task-error">{probeError.message || tr("workerTask.readFailed")}</p>}
      {/* Same notice as Settings › Dev servers: a moved server found by its host key, or a host-key / alias problem. */}
      <ConnectionNote info={probeError && "sshIssue" in probeError && probeError.sshIssue ? { sshIssue: probeError.sshIssue }
        : listError && "sshIssue" in listError && listError.sshIssue ? { sshIssue: listError.sshIssue } : connectionInfo(probe)}
        errorClassName="worker-task-error" />
      <button type="button" className="worker-task-button" disabled={action.busy || (!probe && probeError === null)} onClick={() => {
        setProbe(undefined); recheckProbe((n) => n + 1);
      }}>{tr("workerTask.recheck")}</button>
    </div>
    {!newOnly && <div className="worker-task-history">
      <div className="worker-task-field">
        <span>{tr("workerTask.tasks")}</span>
        <AppSelect aria-label={tr("workerTask.tasks")} value={selected?.id ?? ""} disabled={action.busy}
          onValueChange={(id) => {
            if (action.pending.current) return;
            select(tasks.get(id) ?? null);
            action.clearError();
          }} options={[{ value: "", label: tr("workerTask.new") }, ...[...tasks.values()].map((item) => ({ value: item.id,
            label: tr("workerTask.taskOption", { repo: item.repo, branch: item.branch || item.base, state: tr(`workerTask.state.${item.state}`), id: item.id.slice(0, 8) }),
          }))]} />
      </div>
      <button type="button" className="worker-task-button" disabled={loadingList || action.busy} onClick={() => {
        setLoadingList(true); refreshList((n) => n + 1);
      }}>{tr("workerTask.refreshList")}</button>
      {loadingList && <p role="status">{tr("workerTask.loading")}</p>}
      {listError && !listError.transport && <p role="alert" className="worker-task-error">{listError.message || tr("workerTask.readFailed")}</p>}
      {!tasks.size && !loadingList && !offline && <p>{tr("workerTask.noTasks")}</p>}
    </div>}
    <div className="worker-task-card">
      {selected ? <WorkerTaskDetail key={selected.id} offline={offline} initial={selected} serverId={serverId} action={action}
        canPublish={canPublish} canUseModel={canUseModel} updateTask={updateTask} tr={tr} />
        : <WorkerStartForm key="new" resumeBranch={resumeBranch} serverId={serverId} repoHint={repoHint} ready={!offline && canUseModel} models={models} action={action} tr={tr}
          agentPublish={!!probe?.version && compareVersions(probe.version, MIN_PUBLISH_WORKER_VERSION) >= 0}
          onStarted={(task, prompt) => {
            updateTask(task);
            if (onWorkerSessionCreated) onWorkerSessionCreated(startedWorkerSession(serverId, serverName, task, prompt, probe?.version));
            else select(task);
          }} />}
      {action.busy && <p role="status">{tr("workerTask.pending")}</p>}
      {action.error?.transport && !connectionFailed && <p role="alert" className="worker-task-error">
        {tr(action.error.transport === "start" ? "workerTask.startUnconfirmed"
          : action.error.transport === "send" ? "workerTask.sendUnconfirmed" : "workerTask.unreachable")}
      </p>}
      {action.error && !action.error.transport && <p role="alert" className="worker-task-error">{action.error.message || tr("workerTask.requestFailed")}</p>}
    </div>
  </>;
}

export function WorkerStartForm({ resumeBranch, serverId, repoHint, ready, models, action, tr, onStarted, agentPublish }: {
  agentPublish?: boolean;
  resumeBranch?: string; serverId: string; repoHint: string; ready: boolean; models: string[]; action: WorkerAction; tr: WorkerTaskText; onStarted: (task: WorkerTask, prompt: string) => void;
}) {
  const { t } = useI18n();
  const [repo, setRepo] = useState(repoHint);
  const [selectedBase, setBase] = useState(resumeBranch);
  const base = selectedBase ?? (agentPublish ? "" : "main");
  const [branch, setBranch] = useState(() => resumeBranch ? "" : newWorkerBranch());
  const [model, setModel] = useState("");
  const [prompt, setPrompt] = useState("");
  const [blocked, setBlocked] = useState(false);
  const attempt = useRef<{ key: string; id: string } | null>(null);
  const canStart = ready && /^[\w.-]+\/[\w.-]+$/.test(repo.trim()) && Boolean((agentPublish || base.trim()) && prompt.trim())
    && (!branch.trim() || branch.trim() !== base.trim()) && models.includes(model);
  const start = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canStart || action.pending.current) return;
    action.clearError();
    if (!agentPublish && workerMergeIntent(prompt)) { setBlocked(true); return; }
    const input: WorkerStart = { repo: repo.trim(), base: base.trim(), ...(branch.trim() ? { branch: branch.trim() } : {}), model, prompt };
    const key = JSON.stringify(input);
    void action.run(async (signal) => {
      // Retries of the same form keep the same UUID, including when the first
      // response was lost after the Worker accepted it.
      const id = attempt.current?.key === key ? attempt.current.id : crypto.randomUUID();
      attempt.current = { key, id };
      onStarted(await requestWorker(serverId, "start", { id, ...input }, signal), prompt);
    });
  };
  return <form className="worker-task-form" onSubmit={start}>
    <h2>{tr("workerTask.new")}</h2>
    <fieldset disabled={action.busy} className="worker-task-form">
      <label className="worker-task-field">{tr("workerTask.repo")}<input value={repo} onChange={(event) => setRepo(event.target.value)} required autoComplete="off" spellCheck={false} /></label>
      <div className="worker-task-grid">
        <label className="worker-task-field">{tr("workerTask.base")}<input value={base} onChange={(event) => setBase(event.target.value)}
          required={!agentPublish} placeholder={agentPublish ? t("chat.cloudDefaultBranch") : undefined} autoComplete="off" spellCheck={false} /></label>
        <label className="worker-task-field">{tr("workerTask.branch")}<input value={branch} onChange={(event) => setBranch(event.target.value)} autoComplete="off" spellCheck={false} /></label>
      </div>
      <div className="worker-task-field">
        <span>{tr("workerTask.model")}</span>
        <AppSelect aria-label={tr("workerTask.model")} value={models.includes(model) ? model : ""} onValueChange={setModel}
          placeholder={tr(ready && !models.length ? "workerTask.noModels" : "workerTask.modelChoose")} disabled={action.busy || !models.length}
          options={models.map((value) => ({ value, label: value }))} />
      </div>
      <label className="worker-task-field">{tr("workerTask.prompt")}<textarea value={prompt} onChange={(event) => { setPrompt(event.target.value); setBlocked(false); }} required rows={5} /></label>
      {blocked && <p role="alert" className="worker-task-error">{tr("workerTask.mergeBlocked")}</p>}
      <div className="worker-task-actions"><button type="submit" className="worker-task-button worker-task-primary" disabled={!canStart || action.busy}>{tr("workerTask.start")}</button></div>
    </fieldset>
  </form>;
}

function newWorkerBranch() {
  return `pi/${new Date().toISOString().slice(0, 10)}-${crypto.randomUUID().slice(0, 4)}`;
}

export function WorkerProjectSessions({ current, sessions, onCreated, children }: {
  current?: ProjectWorker; sessions: SessionInfo[]; onCreated: (session: SessionInfo) => void; children: React.ReactNode;
}) {
  const [draft, setDraft] = useState<{ worker: ProjectWorker; resume?: boolean }>();
  const [finished, setFinished] = useState(() => new Set<string>());
  const dialog = useRef<HTMLDivElement>(null);
  const { t } = useI18n();
  const tr = useWorkerTaskText();
  useEffect(() => {
    if (draft) return openStackedDialog(document, dialog.current, () => setDraft(undefined));
  }, [draft]);
  return <WorkerProjectContext.Provider value={{
    current, finished, sessions,
    finish: (...ids) => setFinished(previous => new Set([...previous, ...ids])),
    open: (worker, resume) => setDraft({ worker, resume }),
  }}>
    {children}
    {draft && <div className="project-trust-backdrop">
      <div ref={dialog} role="dialog" aria-modal="true" tabIndex={-1} aria-label={t("projects.new", { repo: draft.worker.repo })}
        className="project-trust-dialog worker-project-dialog">
        <div className="servers-settings-heading">
          <strong>{draft.worker.serverName} · {draft.worker.repo}</strong>
          <button className="worker-task-button" onClick={() => setDraft(undefined)}>{t("servers.cancel")}</button>
        </div>
        <WorkerServerView newOnly serverId={draft.worker.serverId} serverName={draft.worker.serverName}
          repoHint={draft.worker.repo} resumeBranch={draft.resume ? draft.worker.branch || draft.worker.base : undefined} tr={tr}
          onWorkerSessionCreated={session => {
            const project = sessions.find(row => row.worker?.serverId === draft.worker.serverId
              && sameProject(row.worker.repo, session.worker?.repo));
            setDraft(undefined);
            onCreated(project ? { ...session, cwd: project.cwd } : session);
          }} />
      </div>
    </div>}
  </WorkerProjectContext.Provider>;
}
