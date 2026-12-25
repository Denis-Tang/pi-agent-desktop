"use client";

import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { useEnterSendMode } from "@/hooks/useEnterSendMode";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { cloudPromptTextError, isCloudSwarmPrompt } from "@/lib/cloud-prompt";
import { getDraft, restoreDraftSubmission, setDraft, type ChatDraft } from "@/lib/draft-store";
import { getBase64DecodedByteLength } from "@/lib/image-attachments";
import { isImeComposing } from "@/lib/ime";
import {
  MAX_SEND_IMAGES, MAX_SEND_IMAGE_BYTES, MAX_SEND_IMAGES_TOTAL_BYTES, SEND_IMAGE_TYPES,
  validSendImages, workerSessionId, type WorkerStreamingBehavior,
} from "@/lib/worker-chat";
import type { AttachedImage, ChatInputHandle } from "./ChatInput";
import { AtelierIcon } from "./AtelierIcon";
import { MIN_PROJECT_WORKER_VERSION, workerWorkspaceKind, type FinishBlocker } from "@/lib/worker-projects";
import { useWorkerAction } from "./WorkerTaskDetail";
import { requestWorker } from "./worker-task-client";
import { useWorkerProject, type ProjectWorker, useWorkerTaskText } from "./worker-task-text";

export type WorkerSection = "changes" | "deliveries";

export function WorkerSessionBar({ worker, onOpen }: {
  worker: ProjectWorker;
  onOpen?: (section: WorkerSection) => void;
}) {
  const { t } = useI18n();
  const tr = useWorkerTaskText();
  const { current, finished, finish, open } = useWorkerProject();
  const id = workerSessionId(worker);
  const row = current && workerSessionId(current) === id ? current : undefined;
  const done = worker.finished || row?.finished || finished.has(id);
  const capable = row?.projectsCapable ?? worker.projectsCapable;
  const setup = row?.setup ?? worker.setup;
  const [finishedCheckout, setFinishedCheckout] = useState<{ id: string; branch: string }>();
  const branch = (finishedCheckout?.id === id ? finishedCheckout.branch : undefined)
    ?? (row?.finished ? row.branch : worker.branch) ?? worker.base;
  useEffect(() => {
    if (done && !finished.has(id)) finish(id);
  }, [done, id, finish, finished]);
  // Folder and scratch sessions have no repository or publish/finish action.
  // The internal routing id is not a user-facing branch or project name.
  if (workerWorkspaceKind(worker.repo)) {
    return worker.offline ? <div className="worker-session-bar">{worker.serverName} · {t("worker.offline")}</div> : null;
  }
  return <div className="worker-session-bar">
    <div><AtelierIcon kind="cloud" size={16} />
      <span>{[worker.serverName, worker.repo, branch || worker.base,
        done ? t("projects.ended") : worker.offline ? t("worker.offline") : tr(`workerTask.state.${worker.state}`)].join(" · ")}</span>
    </div>
    <div className="worker-session-actions">
      {!done && <button className="worker-task-button" onClick={() => onOpen?.("changes")}>{t("worker.changes")}</button>}
      <button className="worker-task-button" onClick={() => onOpen?.("deliveries")}>{t("worker.deliveries")}</button>
      {done ? <button className="worker-task-button" onClick={() => open({ ...worker, branch }, true)}>{t("projects.resume")}</button>
        : capable && !worker.offline && <FinishWork key={id + worker.state} worker={worker}
          onFinished={branch => {
            if (branch) setFinishedCheckout({ id, branch });
            finish(id);
          }} />}
    </div>
    {capable === false && <span>{t("projects.upgrade", { version: MIN_PROJECT_WORKER_VERSION })}</span>}
    {!done && capable && setup && <SetupNotice key={id + setup.state} worker={worker} setup={setup} />}
  </div>;
}

export function finishFields(id: string, confirmed?: FinishBlocker) {
  return confirmed === "dirty" || confirmed === "unpushed" ? { id, force: true as const } : { id };
}

function FinishWork({ worker, onFinished }: { worker: ProjectWorker; onFinished: (branch?: string) => void }) {
  const { t } = useI18n();
  const action = useWorkerAction();
  const [blocked, setBlocked] = useState<FinishBlocker>();
  function send(confirmed?: FinishBlocker) {
    setBlocked(undefined);
    void action.run(async signal => {
      const reply = await requestWorker(worker.serverId, "finish", finishFields(worker.taskId, confirmed), signal);
      if ("blocked" in reply) setBlocked(reply.blocked);
      else onFinished(reply.branch);
    });
  }
  return <>
    <button className="worker-task-button worker-task-danger" disabled={action.busy || !!blocked && blocked !== "running"}
      onClick={() => send()}>{t("projects.finish")}</button>
    {blocked && <div className="worker-project-warning" role="alert">
      <span>{t(`projects.${blocked}`)}</span>
      {blocked !== "running" && <>
        <button className="worker-task-button" onClick={() => setBlocked(undefined)}>{t("servers.cancel")}</button>
        <button className="worker-task-button worker-task-danger" onClick={() => send(blocked)}>{t("projects.discard")}</button>
      </>}
    </div>}
    {action.error && <span role="alert">{t("projects.error")}</span>}
  </>;
}

function SetupNotice({ worker, setup }: { worker: ProjectWorker; setup: NonNullable<ProjectWorker["setup"]> }) {
  const { t } = useI18n();
  const action = useWorkerAction();
  const [log, setLog] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  if (setup.state === "running") return <span role="status">{t("projects.preparing")}</span>;
  if (setup.state === "stopped" || setup.state === "interrupted") return <span role="status">{t("projects.retrySetup")}</span>;
  if (setup.state !== "failed") return null;
  return <div className="worker-project-warning" role="alert">
    <span>{t(setup.phase === "repo" ? "projects.repoFailed" : "projects.scriptFailed")}</span>
    <button className="worker-task-button" aria-expanded={expanded} disabled={action.busy} onClick={() => {
      if (log !== undefined) return setExpanded(!expanded);
      void action.run(async signal => {
        const result = await requestWorker(worker.serverId, "setupLog", { id: worker.taskId }, signal);
        setLog(result.log);
        setExpanded(true);
      });
    }}>{t(expanded ? "projects.hide" : "projects.log")}</button>
    {action.error && <span>{t("projects.error")}</span>}
    {expanded && <pre>{log || t("projects.emptyLog")}</pre>}
  </div>;
}

const empty = { value: "", images: [] };
const mib = 1024 * 1024;

// Worker prompts have no local expansion, outbox or model picker.
// Keep the shared draft and submission contract so a rejected turn restores here.
export function WorkerComposer({ sessionId, model, running, onSend, onStreamingSend, onAbort, ref }: {
  sessionId: string;
  model: string;
  running: boolean;
  onSend: (text: string, images?: AttachedImage[]) => void;
  onStreamingSend?: (text: string, behavior: WorkerStreamingBehavior, images?: AttachedImage[]) => void;
  onAbort: () => void;
  ref?: Ref<ChatInputHandle>;
}) {
  const { t } = useI18n();
  const tr = useWorkerTaskText();
  const { current, finished } = useWorkerProject();
  const readOnly = finished.has(sessionId) || (current?.finished && workerSessionId(current) === sessionId);
  const mobile = useIsMobile();
  const enterSendMode = useEnterSendMode();
  const ctrlEnter = mobile || enterSendMode === "ctrlEnter";
  const editor = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [draft, setCurrent] = useState<ChatDraft>(() => getDraft(sessionId) ?? empty);
  const [reading, setReading] = useState(false);
  const [rejected, setRejected] = useState(false);
  const { value, images } = draft;
  const limits = t("worker.limits", {
    count: MAX_SEND_IMAGES, each: MAX_SEND_IMAGE_BYTES / mib, total: MAX_SEND_IMAGES_TOTAL_BYTES / mib,
  });
  const blocked = !!cloudPromptTextError(value) || isCloudSwarmPrompt(value);
  const hasDraft = !!value.trim() || images.length > 0;
  const canSend = !readOnly && !reading && !blocked && hasDraft && (!running || !!onStreamingSend);
  const showStop = running && (!onStreamingSend || !hasDraft);
  function update(next: ChatDraft) {
    setDraft(sessionId, next);
    setCurrent(next);
  }
  async function addImages(files: File[]) {
    if (readOnly || reading || !files.length) return;
    const total = images.reduce((sum, image) => sum + (getBase64DecodedByteLength(image.data) ?? 0), 0);
    if (files.length + images.length > MAX_SEND_IMAGES
      || files.some(file => !SEND_IMAGE_TYPES.includes(file.type) || !file.size || file.size > MAX_SEND_IMAGE_BYTES)
      || files.reduce((sum, file) => sum + file.size, total) > MAX_SEND_IMAGES_TOTAL_BYTES) {
      setRejected(true);
      return;
    }
    setReading(true);
    try {
      const added = await Promise.all(files.map(file => new Promise<{ data: string; mimeType: string }>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ data: String(reader.result).split(",")[1], mimeType: file.type });
        reader.onerror = reject;
        reader.readAsDataURL(file);
      })));
      if (!editor.current) return;
      const current = getDraft(sessionId) ?? empty;
      const next = [...current.images, ...added];
      if (!validSendImages(next)) return setRejected(true);
      update({ ...current, images: next });
      setRejected(false);
    } catch {
      setRejected(true);
    } finally {
      setReading(false);
    }
  }
  function submit(afterCompletion: boolean) {
    if (!canSend) return;
    if (!validSendImages(images)) return setRejected(true);
    const attachments = images.map(image => ({ ...image, previewUrl: `data:${image.mimeType};base64,${image.data}` }));
    update(empty);
    setRejected(false);
    if (running) onStreamingSend?.(value.trim(), afterCompletion ? "followUp" : "steer", attachments);
    else onSend(value.trim(), attachments);
  }
  useImperativeHandle(ref, () => ({
    focus: () => editor.current?.focus(),
    addImages,
    restoreSubmission(text, attachments, key = sessionId) {
      const restored = restoreDraftSubmission(key, text, attachments);
      if (key === sessionId) setCurrent(restored);
    },
    // The task id is permanent. Local project and extension edits are unavailable.
    flushDraft() {}, rekeyDraft() {}, insertText() {}, insertQuote() {}, insertIfEmpty() {},
    setText() {}, pasteText() {}, prependText() {}, replaceMessage: () => false, addTextFiles: async () => [],
  }));
  if (readOnly) return <div className="worker-composer"><div className="worker-editor">
    <textarea rows={1} readOnly value={value} placeholder={t("projects.ended")} aria-label={t("projects.ended")} />
  </div></div>;
  const action = t(showStop ? "chat.stopAgent" : running ? "chat.steerMessage" : "chat.send");
  const title = running && !showStop ? `${t("chat.steerHint")} · ${t("chat.followUpShortcut", {
    shortcut: ctrlEnter ? "Ctrl/Cmd+Alt+Enter" : "Alt+Enter",
  })}` : action;
  return <div className="worker-composer">
    {images.length > 0 && <div className="worker-images">
      {images.map((image, index) => <button key={index} aria-label={t("worker.remove", { index: index + 1 })}
        onClick={() => { update({ value, images: images.filter((_, i) => i !== index) }); setRejected(false); }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img alt="" src={`data:${image.mimeType};base64,${image.data}`} />
        <AtelierIcon kind="close" size={12} />
      </button>)}
    </div>}
    <div className="worker-editor chat-composer">
      <input hidden type="file" multiple accept={SEND_IMAGE_TYPES.join(",")} ref={picker}
        onChange={e => { void addImages(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
      <button className="native-toolbar-button composer-attach-button" title={limits} aria-label={t("chat.attachImage")} onClick={() => picker.current?.click()}>
        <AtelierIcon kind="plus" size={16} />
      </button>
      <textarea rows={1} ref={editor} value={value} placeholder={t("worker.prompt")} aria-label={t("worker.prompt")}
        onChange={e => update({ images, value: e.target.value })}
        onPaste={e => {
          if (!e.clipboardData.files.length) return;
          e.preventDefault();
          void addImages(Array.from(e.clipboardData.files));
        }}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && (!ctrlEnter || e.ctrlKey || e.metaKey) && !isImeComposing(e)) {
            e.preventDefault();
            submit(e.altKey);
          }
        }} />
      <button type="button" className="native-primary-button composer-send-button" data-action={showStop ? "stop" : running ? "steer" : "send"}
        aria-label={action} title={title} disabled={!showStop && !canSend} onClick={showStop ? onAbort : e => submit(e.altKey)}>
        <AtelierIcon kind={showStop ? "stop" : "send"} size={16} />
      </button>
    </div>
    <div className="worker-caption" role="status">
      <span>{model}</span>
      {running && <span>{onStreamingSend ? tr("workerTask.state.running") : t("worker.busy")}</span>}
      {blocked && <span>{t("worker.unsupported")}</span>}
      {rejected && <span>{limits}</span>}
    </div>
  </div>;
}
