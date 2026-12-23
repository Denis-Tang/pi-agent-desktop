"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useDragDrop } from "@/hooks/useDragDrop";
import { useI18n } from "@/hooks/useI18n";
import { getDraft, setRemoteDraft } from "@/lib/draft-store";
import type { SessionInfo } from "@/lib/types";
import { compareVersions } from "@/lib/worker-chat";
import { MIN_PUBLISH_WORKER_VERSION, MIN_WORKSPACE_WORKER_VERSION } from "@/lib/worker-projects";
import { AppSelect } from "./AppSelect";
import { ChatInput, type AttachedImage, type ChatInputHandle } from "./ChatInput";
import { ComposerWorkLocation, type CloudLocationPicker, type RemoteTarget } from "./ComposerWorkLocation";
import { rememberRemoteProject } from "./composer-cloud-projects";
import { NewSessionWelcome } from "./NewSessionWelcome";
import { useServerUsbLabels } from "./ServerUsbFields";
import { isWorkerModel, rememberWorkerTasks, requestWorker, workerErrorDetail, workerMergeIntent,
  workerStartMode, type WorkerError, type WorkerProbe, type WorkerStart } from "./worker-task-client";
import { useWorkerTaskText } from "./worker-task-text";
import { startedWorkerSession } from "./WorkerTaskPanel";

const modelSelections = new Map<string, string>();
const pendingStarts = new Map<string, string>();
const modelPreferenceKey = (serverId: string) => `pi:worker-composer-model:${serverId}`;

function rememberedModel(serverId: string) {
  const selected = modelSelections.get(serverId);
  if (selected) return selected;
  try { return localStorage.getItem(modelPreferenceKey(serverId)) ?? ""; } catch { return ""; }
}

function rememberModel(serverId: string, model: string) {
  modelSelections.set(serverId, model);
  try { localStorage.setItem(modelPreferenceKey(serverId), model); } catch { /* in-memory selection remains available */ }
}

async function startReceiptKey(serverId: string, request: WorkerStart) {
  // A lost response may still have started the task. Key its receipt by the exact
  // submission, including images, without writing the payload to retry storage.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([serverId, request])));
  const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `pi:worker-composer-pending:${fingerprint}`;
}

export function RemoteComposer({ picker, target, available, modelsRefreshKey, onCreated, draftKey, chatInputRef, onAudioUnlock }: {
  picker: CloudLocationPicker;
  target: RemoteTarget;
  available: boolean;
  modelsRefreshKey?: number;
  onCreated?: (session: SessionInfo) => void;
  draftKey: string;
  chatInputRef: RefObject<ChatInputHandle | null>;
  onAudioUnlock?: () => void;
}) {
  const { t } = useI18n();
  const tr = useWorkerTaskText();
  const usbText = useServerUsbLabels();
  const { id: serverId, name: serverName } = target.server;
  const { repo, branch: base } = target;
  const targetKey = JSON.stringify([serverId, repo, base, draftKey]);
  const probeKey = JSON.stringify([serverId, available, picker.catalog?.revision, modelsRefreshKey]);
  const [loaded, setLoaded] = useState<{ key: string; probe?: WorkerProbe; selection?: string; error?: WorkerError } | null>(null);
  const current = loaded?.key === probeKey ? loaded : null;
  if (loaded && !current) setLoaded(null);
  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    void requestWorker(serverId, "probe", {}, controller.signal).then((probe) => {
      if (!controller.signal.aborted) setLoaded({ key: probeKey, probe, selection: rememberedModel(serverId) });
    }).catch((error) => {
      if (!controller.signal.aborted) setLoaded({ key: probeKey, error: workerErrorDetail(error) });
    });
    return () => controller.abort();
  }, [available, probeKey, serverId]);

  const probe = current?.probe;
  const ready = Boolean(probe?.installed && probe.authorized);
  const models = ready ? [...new Set(probe?.models.filter(isWorkerModel))] : [];
  const selection = current?.selection ?? "";
  const model = models.includes(selection) ? selection : models[0];
  const modelSeparator = model?.indexOf("/") ?? -1;
  const inputModel = model ? { provider: model.slice(0, modelSeparator), modelId: model.slice(modelSeparator + 1) } : null;
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{ key: string; error: string } | null>(null);
  const sendingRef = useRef(false);
  const mounted = useRef(false);
  const locationChoice = useRef(0);
  const onDrop = useCallback((files: File[]) => {
    if (!sendingRef.current) chatInputRef.current?.addImages(files);
  }, [chatInputRef]);
  const { handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => () => { ++locationChoice.current; }, [targetKey]);

  const startMode = workerStartMode(repo, probe?.version);
  const canSend = Boolean(onCreated && available && repo && model && !sending && startMode);
  const failureKey = JSON.stringify([targetKey, model]);
  const currentFailure = failure?.key === failureKey ? failure.error : null;
  const workerMessage = (detail: WorkerError, fallback: string) => {
    if (detail.sshIssue === "host-key") return t("servers.hostKeyFailed");
    if (detail.sshIssue === "missing-alias") return t("servers.hostKeyAliasHint");
    if (detail.sshIssue) return usbText[detail.sshIssue];
    return detail.message || fallback;
  };

  const send = async (prompt: string, images?: AttachedImage[]) => {
    if (!canSend || !onCreated || !model || !startMode || sendingRef.current) return;
    if ((!probe?.version || compareVersions(probe.version, MIN_PUBLISH_WORKER_VERSION) < 0) && workerMergeIntent(prompt)) {
      setFailure({ key: failureKey, error: tr("workerTask.mergeBlocked") });
      return;
    }
    const choice = ++locationChoice.current;
    const isCurrent = () => mounted.current && locationChoice.current === choice;
    sendingRef.current = true;
    setSending(true);
    setFailure(null);
    rememberModel(serverId, model);
    const request: WorkerStart = { repo, base: startMode.workspaceKind ? "" : base, model, prompt, ...startMode,
      images: images?.map(({ data, mimeType }) => ({ type: "image", data, mimeType })) };
    let session: SessionInfo | undefined;
    try {
      const key = await startReceiptKey(serverId, request);
      if (!isCurrent()) return;
      let id = pendingStarts.get(key);
      try { id ??= sessionStorage.getItem(key) ?? undefined; } catch { /* private browsing */ }
      id ??= crypto.randomUUID();
      pendingStarts.set(key, id);
      try { sessionStorage.setItem(key, id); } catch { /* in-memory retry remains available */ }
      const task = await requestWorker(serverId, "start", { id, ...request }, new AbortController().signal);
      // The first history read resolves the task through the local summary.
      // Do not race it against the cache write or resubmit an accepted start.
      await rememberWorkerTasks(serverId, [task]);
      rememberRemoteProject(serverId, repo, request.base);
      pendingStarts.delete(key);
      try { sessionStorage.removeItem(key); } catch { /* private browsing */ }
      if (!isCurrent()) return;
      await chatInputRef.current?.flushDraft();
      if (!isCurrent()) return;
      const draft = getDraft(draftKey);
      if (draft && (draft.value === prompt || draft.value.trim() === prompt)
        && draft.images.length === (request.images?.length ?? 0)
        && draft.images.every(({ data, mimeType }, index) => data === request.images?.[index].data && mimeType === request.images?.[index].mimeType)) {
        // Only remove the submitted text/images. Keep any local-only files and
        // never clear a newer draft when the start receipt comes back late.
        setRemoteDraft(draftKey, "", []);
      }
      session = startedWorkerSession(serverId, serverName, task, prompt, probe?.version);
    } catch (error) {
      if (isCurrent()) setFailure({ key: failureKey, error: workerMessage(workerErrorDetail(error), t("chat.cloudSendFailed")) });
    } finally {
      if (!session && mounted.current) {
        sendingRef.current = false;
        setSending(false);
      }
    }
    if (session) onCreated(session);
  };

  const probeError = current?.error;
  const error = !available ? t("chat.cloudServerUnavailable") : currentFailure
    ?? (probeError ? workerMessage(probeError, t(probeError.transport ? "chat.cloudOffline" : "chat.modelError"))
      : probe?.installed && !startMode ? t("worker.upgrade", { version: MIN_WORKSPACE_WORKER_VERSION }) : null);

  return (
    <div className="chat-window chat-content composer-remote-preview" onDragEnter={handleDragEnter}
      onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
      <NewSessionWelcome cwd={target.repo} isChat={false} remote />
      <ChatInput ref={chatInputRef} isStreaming={false} draftKey={draftKey} onSend={(prompt, images) => void send(prompt, images)}
        model={inputModel} autoFocus onAudioUnlock={onAudioUnlock}
        workLocationControl={<ComposerWorkLocation {...picker} selected={target} disabled={sending} choose={(next) => {
          if (sendingRef.current) return;
          const choice = ++locationChoice.current;
          const pick = () => { if (mounted.current && !sendingRef.current && choice === locationChoice.current) picker.choose(next); };
          const pending = !next ? chatInputRef.current?.flushDraft() : undefined;
          if (pending) void pending.then(pick);
          else pick();
        }} />}
        remoteStart={{ blocked: !canSend, sending, sendLabel: t(currentFailure ? "chat.cloudRetrySend" : "chat.send"),
          controls: <AppSelect className="composer-remote-model" aria-label={t("chat.selectModel")} value={model ?? ""}
            disabled={sending || !models.length} options={models.map((value) => ({ value, label: value }))}
            placeholder={t(!available ? "chat.selectModel" : probeError ? "chat.modelError" : !probe ? "i18n.loading" : "chat.noModels")}
            onValueChange={(next) => {
              if (sendingRef.current || !current || !models.includes(next)) return;
              rememberModel(serverId, next);
              setLoaded({ ...current, selection: next });
              setFailure(null);
            }} />,
        }} />
      {error && !sending && <div className="composer-remote-note composer-remote-error" role="alert">{error}</div>}
    </div>
  );
}
