"use client";

import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { CloudDeliveries } from "./CloudDeliveries";
import { ConnectionNote, connectionInfo } from "./ServerWorkerControls";
import {
  requestWorker, sameOpenWorkerPR, workerErrorDetail, workerMergeIntent, workerPRBranch, workerPRUrl, workerTaskActive,
  type WorkerError, type WorkerPR, type WorkerProbe, type WorkerReview, type WorkerTask,
} from "./worker-task-client";
import { useI18n } from "@/hooks/useI18n";
import { workerSessionId } from "@/lib/worker-chat";
import { useWorkerProject, type ProjectWorker, useWorkerTaskText, type WorkerTaskText } from "./worker-task-text";

// Serialize mutations in a server view. Leaving the view cancels the HTTP
// wait, not the remote task; re-entering always recovers via list/status.
export function useWorkerAction() {
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<WorkerError | null>(null);
  useLayoutEffect(() => () => { pending.current?.abort(); }, []);
  const run = async (work: (signal: AbortSignal) => Promise<void>) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError(null);
    try { await work(controller.signal); }
    catch (error) { if (!controller.signal.aborted) setError(workerErrorDetail(error)); }
    finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return { pending, busy, error, clearError: () => setError(null), run };
}
export type WorkerAction = ReturnType<typeof useWorkerAction>;

function prStateLabel(state: string, tr: WorkerTaskText) {
  const normalized = state.toLowerCase();
  if (normalized === "open" || normalized === "closed" || normalized === "merged") return tr(`workerTask.pr.${normalized}`);
  return state;
}

async function readPR(serverId: string, id: string, signal: AbortSignal) {
  const result = await requestWorker(serverId, "prStatus", { id }, signal);
  return result.state !== "none" && "number" in result ? result : null;
}

type SessionSection = "changes" | "deliveries";

export function WorkerSessionDetail({ worker, section }: { worker: ProjectWorker; section: SessionSection }) {
  const { serverId, taskId, offline } = worker;
  const projects = useWorkerProject();
  const { t } = useI18n();
  const ended = section === "changes" && (worker.finished || projects.finished.has(workerSessionId(worker)));
  const tr = useWorkerTaskText();
  const action = useWorkerAction();
  const [probe, setProbe] = useState<WorkerProbe>();
  const [error, setError] = useState<WorkerError>();
  useEffect(() => {
    if (ended || offline || section !== "changes") return;
    const controller = new AbortController();
    void requestWorker(serverId, "probe", {}, controller.signal).then((result) => {
      if (!controller.signal.aborted) { setProbe(result); setError(undefined); }
    }).catch((cause) => {
      if (!controller.signal.aborted) { setProbe(undefined); setError(workerErrorDetail(cause)); }
    });
    return () => controller.abort();
  }, [serverId, offline, section, ended]);
  if (ended) return <p role="status" className="worker-caption">{t("projects.ended")}</p>;
  return <section className="worker-task-panel worker-session-detail">
    <div className="worker-task-card">
      <WorkerTaskDetail key={section === "changes" ? `${taskId}:${worker.state}` : taskId}
        section={section} initial={{ ...worker, id: taskId, output: "" }} offline={offline} serverId={serverId}
        action={action} canPublish={section === "changes" && Boolean(probe?.installed && probe.github)} canUseModel={false} tr={tr} />
      {!offline && section === "changes" && <>
        <ConnectionNote info={error?.sshIssue ? { sshIssue: error.sshIssue } : connectionInfo(probe)} errorClassName="worker-task-error" />
        {probe && !probe.github && <p>{tr("workerTask.ghSignIn")}</p>}
        {error && <p role="status">{tr("workerTask.readFailed")}</p>}
        {action.busy && <p role="status">{tr("workerTask.pending")}</p>}
        {action.error && <p role="alert" className="worker-task-error">{tr(action.error.transport ? "workerTask.unreachable" : "workerTask.requestFailed")}</p>}
      </>}
    </div>
  </section>;
}

export function WorkerTaskDetail({ initial, offline, serverId, action, canPublish, canUseModel, updateTask, tr, section }: {
  initial: WorkerTask; offline: boolean; serverId: string; action: WorkerAction; canPublish: boolean; canUseModel: boolean; updateTask?: (task: WorkerTask) => void; tr: WorkerTaskText;
  section?: SessionSection;
}) {
  const { id } = initial;
  const { busy, pending, run } = action;
  const [snapshot, setTask] = useState(initial);
  // Chat owns its run status. The changes panel reads checkout branch metadata
  // from the Worker, not from the potentially older session catalog.
  const task = section ? initial : snapshot;
  const [statusError, setStatusError] = useState<WorkerError | null>(null);
  const [statusVersion, refreshStatus] = useState(0);
  const [fresh, setFresh] = useState(Boolean(section));
  const [followUp, setFollowUp] = useState("");
  const sendAttempt = useRef<{ prompt: string; requestId: string } | null>(null);
  const [review, setReview] = useState<WorkerReview>();
  const [pr, setPR] = useState<WorkerPR | null>();
  const [prReadError, setPRReadError] = useState<WorkerError | null>(null);
  const [prVersion, refreshPR] = useState(0);
  const [mergeError, setMergeError] = useState<"workerTask.mergeBlocked" | "workerTask.prChanged" | null>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [branch, setBranch] = useState("");
  const active = workerTaskActive(task);
  const viewingActiveChat = section === "changes" && active;
  const canReadPR = !offline && canPublish && fresh && !active;
  const canOperate = fresh && !active && !busy;
  const { manual, working, needsPRBranch, manualTopic } = workerPRBranch(snapshot, review);
  const workingBranch = working ?? tr("workerTask.detached");
  const canCreatePR = canOperate && canPublish && pr === null && Boolean(review?.diff && title.trim())
    && (manual ? manualTopic : !needsPRBranch || Boolean(branch.trim() && branch.trim() !== task.base && branch.trim() !== workingBranch));
  const mergeable = canOperate && canPublish && pr?.state.toLowerCase() === "open";
  const prUrl = pr ? workerPRUrl(pr.url) : undefined;

  useEffect(() => {
    if (section === "deliveries" || viewingActiveChat || busy || offline) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      let poll = !section;
      try {
        const data = await requestWorker(serverId, "status", { id }, controller.signal);
        if (controller.signal.aborted || pending.current) return;
        setTask(data);
        updateTask?.(data);
        setStatusError(null);
        setFresh(true);
        if (workerTaskActive(data)) setReview(undefined);
        poll = !section && workerTaskActive(data);
      } catch (error) {
        if (controller.signal.aborted || pending.current) return;
        setStatusError(workerErrorDetail(error));
        setFresh(false);
      }
      if (poll) timer = setTimeout(refresh, 2_000);
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [section, viewingActiveChat, busy, id, offline, pending, serverId, statusVersion, updateTask]);

  useEffect(() => {
    // The Worker rejects Git operations while it is running a task, even
    // when that task already has a PR. Resume reads when status becomes idle.
    if (!canReadPR) return;
    const controller = new AbortController();
    void readPR(serverId, id, controller.signal).then((next) => {
      if (!controller.signal.aborted) { setPR(next); setPRReadError(null); }
    }).catch((error) => {
      if (!controller.signal.aborted) { setPR(undefined); setPRReadError(workerErrorDetail(error)); }
    });
    return () => controller.abort();
  }, [canReadPR, id, prVersion, serverId]);

  const merge = (number?: number, fromPrompt = false) => {
    if (pending.current) return;
    action.clearError();
    setMergeError(null);
    if (!mergeable || !pr || (number !== undefined && number !== pr.number)) {
      setMergeError("workerTask.mergeBlocked");
      return;
    }
    void run(async (signal) => {
      // No merge target comes directly from user text or a fresh-but-unseen
      // status response. The same open PR and HEAD must still be displayed.
      const latest = await readPR(serverId, id, signal);
      if (!sameOpenWorkerPR(pr, latest)) {
        setPR(latest);
        setMergeError("workerTask.prChanged");
        return;
      }
      try {
        setPR(await requestWorker(serverId, "merge", { id, number: pr.number, expectedHead: pr.head }, signal));
        if (fromPrompt) setFollowUp("");
      } catch (error) {
        // If the response was lost or GitHub rejected the expected HEAD, get
        // a new snapshot explicitly before enabling another merge.
        if (!signal.aborted) setPR(undefined);
        throw error;
      }
    });
  };

  const send = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!followUp.trim() || pending.current) return;
    const intent = workerMergeIntent(followUp);
    if (intent === "blocked") { action.clearError(); setMergeError("workerTask.mergeBlocked"); return; }
    if (intent) { merge(intent.number, true); return; }
    if (!canOperate || !canUseModel) return;
    setMergeError(null);
    const prompt = followUp;
    void run(async (signal) => {
      setFresh(false);
      setReview(undefined);
      const requestId = sendAttempt.current?.prompt === prompt ? sendAttempt.current.requestId : crypto.randomUUID();
      sendAttempt.current = { prompt, requestId };
      const next = await requestWorker(serverId, "send", { id, prompt, requestId }, signal);
      sendAttempt.current = null;
      setTask(next);
      updateTask?.(next);
      setFollowUp("");
    });
  };

  const reviewDiff = () => {
    if (!canOperate) return;
    void run(async (signal) => {
      setReview(undefined);
      setReview(await requestWorker(serverId, "diff", { id }, signal));
    });
  };

  const createPR = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canCreatePR || !review) return;
    void run(async (signal) => {
      try {
        setPR(await requestWorker(serverId, "pr", { id, title: title.trim(), ...(body.trim() ? { body } : {}),
          ...(needsPRBranch ? { branch: branch.trim() } : {}), expectedHead: review.head, reviewId: review.reviewId }, signal));
      } catch (error) {
        if (!signal.aborted) { setReview(undefined); setPR(undefined); }
        throw error;
      }
    });
  };

  const heading = <>
    <div className="worker-task-title-row">
      <h2>{task.repo}</h2>
      <span role="status" className="worker-task-state" data-state={task.state}>{tr(`workerTask.state.${task.state}`)}</span>
    </div>
    <p>{tr("workerTask.metadata", { base: task.base, branch: workingBranch, model: task.model })}</p>
    {!section && <code>{id}</code>}
  </>;
  if (offline || (task.finished && !section)) return <div className="worker-task-form">
    {heading}
    {offline && <p role="status">{tr("workerTask.offline")}</p>}
    {section !== "changes" && <CloudDeliveries serverId={serverId} taskId={id} taskState={task.state} readOnly />}
  </div>;

  return <div className="worker-task-form">
    {heading}
    {!section && <div className="worker-task-actions">
      <button type="button" className="worker-task-button" disabled={busy} onClick={() => {
        setFresh(false); refreshStatus((n) => n + 1);
      }}>{tr("workerTask.refreshStatus")}</button>
      {active && <button type="button" className="worker-task-button worker-task-danger" disabled={busy} onClick={() => void run(async (signal) => {
        setReview(undefined);
        const next = await requestWorker(serverId, "stop", { id }, signal);
        setTask(next);
        updateTask?.(next);
      })}>{tr("workerTask.stop")}</button>}
    </div>}
    {!action.error?.transport && (statusError?.transport || (canPublish && prReadError?.transport)) &&
      <p role="alert" className="worker-task-error">{tr("workerTask.unreachable")}</p>}
    {statusError && !statusError.transport && <p role="alert" className="worker-task-error">{statusError.message || tr("workerTask.readFailed")}</p>}
    {task.error && <p role="alert" className="worker-task-error">{task.error}</p>}
    {!section && <>
      <h3>{tr("workerTask.output")}</h3>
      {task.output ? <pre className="worker-task-output" tabIndex={0} aria-label={tr("workerTask.output")}>{task.output}</pre> : <p>{tr("workerTask.noOutput")}</p>}
    </>}
    {section !== "changes" && <CloudDeliveries serverId={serverId} taskId={id} taskState={task.state} />}
    {!section && <form className="worker-task-form" onSubmit={send}>
      <label className="worker-task-field">{tr("workerTask.followUp")}
        <textarea rows={3} value={followUp} disabled={busy} onChange={(event) => { setFollowUp(event.target.value); setMergeError(null); }} required />
      </label>
      {canPublish && <p>{tr("workerTask.mergeHint")}</p>}
      <div className="worker-task-actions">
        <button type="submit" className="worker-task-button worker-task-primary"
          disabled={!canOperate || !followUp.trim() || (!canUseModel && !workerMergeIntent(followUp))}>{tr("workerTask.send")}</button>
      </div>
    </form>}
    {section !== "deliveries" && <div className="worker-task-review worker-task-form">
      <h3>{tr("workerTask.review")}</h3>
      <p>{tr("workerTask.publishHint")}</p>
      <div className="worker-task-actions">
        <button type="button" className="worker-task-button" disabled={!canOperate} onClick={reviewDiff}>{tr("workerTask.diff")}</button>
        {canPublish && <button type="button" className="worker-task-button" disabled={!canOperate} onClick={() => {
          setPR(undefined); setPRReadError(null); setMergeError(null); refreshPR((n) => n + 1);
        }}>{tr("workerTask.refreshPR")}</button>}
      </div>
      {mergeError && <p role="alert" className="worker-task-error">{tr(mergeError)}</p>}
      {canPublish && (prReadError && !prReadError.transport ? <p role="alert" className="worker-task-error">{prReadError.message || tr("workerTask.readFailed")}</p>
        : pr === null ? <p>{tr("workerTask.prNone")}</p> : pr ? <div className="worker-task-form">
          <div className="worker-task-actions">
            {prUrl ? <a href={prUrl} target="_blank" rel="noreferrer">{tr("workerTask.prNumber", { number: pr.number })}</a> : <span>{tr("workerTask.prNumber", { number: pr.number })}</span>}
            <span role="status">{prStateLabel(pr.state, tr)}</span>
            {pr.state.toLowerCase() === "open" && <button type="button" className="worker-task-button worker-task-primary" disabled={!mergeable}
              onClick={() => merge()}>{tr("workerTask.merge", { number: pr.number })}</button>}
          </div>
          <code>{tr("workerTask.prHead", { head: pr.head })}</code>
        </div> : null)}
      {review && <>
        <code>{tr("workerTask.diffScope", { head: review.head })}</code>
        {review.diff ? <pre className="worker-task-diff" tabIndex={0} aria-label={tr("workerTask.review")}>{review.diff}</pre> : <p>{tr("workerTask.diffEmpty")}</p>}
        {review.diff && canPublish && pr === null && <form className="worker-task-form" onSubmit={createPR}>
          <fieldset disabled={busy} className="worker-task-form">
            <label className="worker-task-field">{tr("workerTask.prTitle")}<input value={title} onChange={(event) => setTitle(event.target.value)} required /></label>
            <label className="worker-task-field">{tr("workerTask.prBody")}<textarea value={body} onChange={(event) => setBody(event.target.value)} rows={3} /></label>
            {needsPRBranch && <label className="worker-task-field">{tr("workerTask.prBranch")}<input value={branch} onChange={(event) => setBranch(event.target.value)} required spellCheck={false} /></label>}
            {manual && !manualTopic && <p>{tr("workerTask.manualBranchHint")}</p>}
            <div className="worker-task-actions"><button type="submit" className="worker-task-button worker-task-primary" disabled={!canCreatePR}>{tr("workerTask.createPR")}</button></div>
          </fieldset>
        </form>}
      </>}
    </div>}
  </div>;
}
