"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { CloudDeliveries } from "./CloudDeliveries";
import type { WorkerAction } from "./WorkerTaskPanel";
import {
  requestWorker, sameOpenWorkerPR, workerErrorDetail, workerMergeIntent, workerPRUrl, workerTaskActive,
  type WorkerError, type WorkerPR, type WorkerReview, type WorkerTask,
} from "./worker-task-client";
import type { WorkerTaskText } from "./worker-task-text";

function prStateLabel(state: string, tr: WorkerTaskText) {
  const normalized = state.toLowerCase();
  if (normalized === "open" || normalized === "closed" || normalized === "merged") return tr(`workerTask.pr.${normalized}`);
  return state;
}

async function readPR(serverId: string, id: string, signal: AbortSignal) {
  const result = await requestWorker(serverId, "prStatus", { id }, signal);
  return result.state !== "none" && "number" in result ? result : null;
}

export function WorkerTaskDetail({ initial, offline, serverId, action, canPublish, canUseModel, updateTask, tr }: {
  initial: WorkerTask; offline: boolean; serverId: string; action: WorkerAction; canPublish: boolean; canUseModel: boolean; updateTask: (task: WorkerTask) => void; tr: WorkerTaskText;
}) {
  const { id } = initial;
  const { busy, pending, run } = action;
  const [task, setTask] = useState(initial);
  const [statusError, setStatusError] = useState<WorkerError | null>(null);
  const [statusVersion, refreshStatus] = useState(0);
  const [fresh, setFresh] = useState(false);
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
  const canReadPR = !offline && canPublish && fresh && !active;
  const canOperate = fresh && !active && !busy;
  const workingBranch = task.branch || task.base;
  const needsPRBranch = task.branch === "main";
  const canCreatePR = canOperate && canPublish && pr === null && Boolean(review?.diff && title.trim())
    && (!needsPRBranch || Boolean(branch.trim() && branch.trim() !== task.base && branch.trim() !== workingBranch));
  const mergeable = canOperate && canPublish && pr?.state.toLowerCase() === "open";
  const prUrl = pr ? workerPRUrl(pr.url) : undefined;

  useEffect(() => {
    if (busy || offline) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      let poll = true;
      try {
        const data = await requestWorker(serverId, "status", { id }, controller.signal);
        if (controller.signal.aborted || pending.current) return;
        setTask(data);
        updateTask(data);
        setStatusError(null);
        setFresh(true);
        if (workerTaskActive(data)) setReview(undefined);
        poll = workerTaskActive(data);
      } catch (error) {
        if (controller.signal.aborted || pending.current) return;
        setStatusError(workerErrorDetail(error));
        setFresh(false);
      }
      if (poll) timer = setTimeout(refresh, 2_000);
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [busy, id, offline, pending, serverId, statusVersion, updateTask]);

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
      updateTask(next);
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
    <code>{id}</code>
  </>;
  if (offline) return <div className="worker-task-form">
    {heading}
    <p role="status">{tr("workerTask.offline")}</p>
    <CloudDeliveries serverId={serverId} taskId={id} taskState={task.state} readOnly />
  </div>;

  return <div className="worker-task-form">
    {heading}
    <div className="worker-task-actions">
      <button type="button" className="worker-task-button" disabled={busy} onClick={() => {
        setFresh(false); refreshStatus((n) => n + 1);
      }}>{tr("workerTask.refreshStatus")}</button>
      {active && <button type="button" className="worker-task-button worker-task-danger" disabled={busy} onClick={() => void run(async (signal) => {
        setReview(undefined);
        const next = await requestWorker(serverId, "stop", { id }, signal);
        setTask(next);
        updateTask(next);
      })}>{tr("workerTask.stop")}</button>}
    </div>
    {!action.error?.transport && (statusError?.transport || (canPublish && prReadError?.transport)) &&
      <p role="alert" className="worker-task-error">{tr("workerTask.unreachable")}</p>}
    {statusError && !statusError.transport && <p role="alert" className="worker-task-error">{statusError.message || tr("workerTask.readFailed")}</p>}
    {task.error && <p role="alert" className="worker-task-error">{task.error}</p>}
    <h3>{tr("workerTask.output")}</h3>
    {task.output ? <pre className="worker-task-output" tabIndex={0} aria-label={tr("workerTask.output")}>{task.output}</pre> : <p>{tr("workerTask.noOutput")}</p>}
    <CloudDeliveries serverId={serverId} taskId={id} taskState={task.state} />
    <form className="worker-task-form" onSubmit={send}>
      <label className="worker-task-field">{tr("workerTask.followUp")}
        <textarea rows={3} value={followUp} disabled={busy} onChange={(event) => { setFollowUp(event.target.value); setMergeError(null); }} required />
      </label>
      {canPublish && <p>{tr("workerTask.mergeHint")}</p>}
      <div className="worker-task-actions">
        <button type="submit" className="worker-task-button worker-task-primary"
          disabled={!canOperate || !followUp.trim() || (!canUseModel && !workerMergeIntent(followUp))}>{tr("workerTask.send")}</button>
      </div>
    </form>
    <div className="worker-task-review worker-task-form">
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
            <div className="worker-task-actions"><button type="submit" className="worker-task-button worker-task-primary" disabled={!canCreatePR}>{tr("workerTask.createPR")}</button></div>
          </fieldset>
        </form>}
      </>}
    </div>
  </div>;
}
