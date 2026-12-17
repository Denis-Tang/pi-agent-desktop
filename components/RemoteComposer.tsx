"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useDragDrop } from "@/hooks/useDragDrop";
import { useI18n } from "@/hooks/useI18n";
import { cloudControllerIssueLabel } from "@/lib/cloud-status";
import { setRemoteDraft } from "@/lib/draft-store";
import type { ModelsData } from "@/lib/models-cache";
import { ChatInput, type AttachedImage, type ChatInputHandle } from "./ChatInput";
import { CloudEnvironmentMenu, ComposerWorkLocation, type CloudLocationPicker, type RemoteTarget } from "./ComposerWorkLocation";
import { ModelSelector } from "./ModelSelector";
import { NewSessionWelcome } from "./NewSessionWelcome";

// Models run on the desktop, but their isolated catalog is separate from the local project's catalog.
function useRemoteModels(refreshKey?: number) {
  const [modelList, setModelList] = useState<ModelsData["modelList"] | null>();
  const [selection, setSelection] = useState<ModelsData["defaultModel"]>(null);
  const [defaultModel, setDefaultModel] = useState<ModelsData["defaultModel"]>(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetch("/api/models?cloud=1", { signal }).then(async (response) => {
      if (!response.ok) throw new Error(response.statusText);
      const data: ModelsData = await response.json();
      if (signal.aborted) return;
      setModelList(!data.modelList.length && data.modelError ? null : data.modelList);
      setDefaultModel(data.defaultModel);
    }).catch(() => { if (!signal.aborted) setModelList(null); });
    return () => controller.abort();
  }, [refreshKey]);
  const options = modelList?.map(({ id, name, provider, providerName }) => ({ modelId: id, name, provider, providerName }));
  const wanted = selection ?? defaultModel;
  const model = options?.find(({ provider, modelId }) => provider === wanted?.provider && modelId === wanted.modelId) ?? null;
  return { options, model, modelList, setSelection };
}

export function RemoteComposer({ picker, target, available, modelsRefreshKey, onCreated, draftKey, chatInputRef, onAudioUnlock }: {
  picker: CloudLocationPicker;
  target: RemoteTarget;
  available: boolean;
  modelsRefreshKey?: number;
  onCreated?: (session: { sessionId: string; cwd: string }, message: string) => void;
  draftKey: string;
  chatInputRef: RefObject<ChatInputHandle | null>;
  onAudioUnlock?: () => void;
}) {
  const { t } = useI18n();
  const { options, model, modelList, setSelection } = useRemoteModels(modelsRefreshKey);
  const [selectedRuntimeKey, setSelectedRuntimeKey] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{ targetKey: string; error: string; taskId?: string; recover?: boolean; checkWorker?: boolean } | null>(null);
  const sendingRef = useRef(false);
  const mounted = useRef(false);
  const locationChoice = useRef(0);
  const onDrop = useCallback((files: File[]) => {
    if (!sendingRef.current) chatInputRef.current?.addImages(files);
  }, [chatInputRef]);
  const { handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);
  const attempts = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const { id: serverId, sshHost } = target.server;
  const { repo, branch: base } = target;
  const targetKey = JSON.stringify([serverId, repo, base]);
  const debianSupported = sshHost === "honor-dev";
  const runtimeKey = available && debianSupported ? JSON.stringify([targetKey, picker.catalog?.revision]) : null;
  const debianSelected = runtimeKey !== null && selectedRuntimeKey === runtimeKey;
  const onDebianChange = useCallback((chosen: boolean) => setSelectedRuntimeKey(chosen ? runtimeKey : null), [runtimeKey]);
  const canSend = Boolean(onCreated && debianSelected && model && !sending);
  const currentFailure = failure?.targetKey === targetKey ? failure : null;
  const storageKey = `pi:cloud-pending:${targetKey}`;

  const send = async (prompt: string, images?: AttachedImage[]) => {
    if (!canSend || !onCreated || !model || sendingRef.current) return;
    ++locationChoice.current;
    const attachments = images?.map(({ data, mimeType }) => ({ type: "image", data, mimeType }));
    // A tab reload can lose an in-flight POST. Persist only its receipt key,
    // not repository content, the message or any credentials.
    let prior = attempts.current.get(targetKey);
    try { prior ??= sessionStorage.getItem(storageKey) ?? undefined; } catch { /* private browsing */ }
    const requestId = prior ?? crypto.randomUUID();
    try { sessionStorage.setItem(storageKey, requestId); } catch { /* in-memory retry remains available */ }
    // A lost response can still mean the server created the task. Retrying the
    // same target must reuse its request ID, whether or not we received a task ID.
    attempts.current.set(targetKey, requestId);
    sendingRef.current = true;
    setSending(true);
    let result: { sessionId: string; cwd: string } | undefined;
    try {
      const response = await fetch("/api/cloud/sessions", {
        method: "POST", cache: "no-store", headers: { "X-Pi-Cloud": "status", "Content-Type": "application/json" },
        body: JSON.stringify({ serverId, repo, base, runtime: "debian", provider: model.provider, modelId: model.modelId,
          message: prompt, images: attachments, requestId, ...(currentFailure?.recover ? { recover: true } : {}) }),
      });
      const data = await response.json() as { sessionId?: unknown; cwd?: unknown; error?: unknown; task?: unknown; recover?: boolean; checkWorker?: boolean; controllerIssue?: unknown } | null;
      if (response.ok && typeof data?.sessionId === "string" && data.sessionId && typeof data.cwd === "string" && data.cwd) {
        try {
          if (sessionStorage.getItem(storageKey) === requestId) sessionStorage.removeItem(storageKey);
        } catch { /* private browsing */ }
        attempts.current.delete(targetKey);
        result = { sessionId: data.sessionId, cwd: data.cwd };
      } else if (mounted.current) {
        const taskId = typeof data?.task === "string" && data.task ? data.task : currentFailure?.taskId;
        const controllerIssue = cloudControllerIssueLabel(data?.controllerIssue);
        setFailure({ targetKey, checkWorker: data?.checkWorker === true, recover: data?.recover === true,
          error: controllerIssue ? t(controllerIssue) : data?.recover ? t("chat.cloudRecoverHint")
            : typeof data?.error === "string" && data.error ? data.error : t("chat.cloudSendFailed"), taskId });
      }
    } catch {
      if (mounted.current) setFailure({ targetKey, error: t("chat.cloudSendFailed"), taskId: currentFailure?.taskId });
    }
    if (!mounted.current) return;
    if (result) {
      // The endpoint already accepted the prompt. Keep any local-only text files,
      // but do not park the sent text and images when the app opens the session.
      setRemoteDraft(draftKey, "", []);
      onCreated(result, prompt);
    } else {
      sendingRef.current = false;
      setSending(false);
    }
  };

  return (
    <div className="chat-window chat-content composer-remote-preview" onDragEnter={handleDragEnter}
      onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
      <NewSessionWelcome cwd={target.repo} isChat={false} remote />
      <ChatInput ref={chatInputRef} isStreaming={false} draftKey={draftKey} onSend={(prompt, images) => void send(prompt, images)}
        model={model} modelList={modelList ?? undefined} autoFocus onAudioUnlock={onAudioUnlock}
        workLocationControl={<ComposerWorkLocation {...picker} selected={target} disabled={sending} choose={(next) => {
          if (sendingRef.current) return;
          const choice = ++locationChoice.current;
          if (next?.server.id !== serverId || next.repo !== repo || next.branch !== base) setSelectedRuntimeKey(null);
          const pick = () => { if (mounted.current && !sendingRef.current && choice === locationChoice.current) picker.choose(next); };
          const pending = !next ? chatInputRef.current?.flushDraft() : undefined;
          if (pending) void pending.then(pick);
          else pick();
        }} />}
        remoteStart={{ blocked: !canSend, sending,
          sendLabel: t(currentFailure?.recover ? "chat.cloudRecover" : currentFailure ? "chat.cloudRetrySend" : "chat.send"),
          controls: <>
            <ModelSelector options={options ?? []} value={model} disabled={sending || !options?.length}
              emptyLabel={t(modelList === undefined ? "i18n.loading" : modelList === null ? "chat.modelError" : options?.length ? "chat.selectModel" : "chat.noModels")}
              onChange={(provider, modelId) => setSelection({ provider, modelId })} />
            <CloudEnvironmentMenu key={JSON.stringify([targetKey, available, picker.catalog?.revision])} serverId={available ? serverId : undefined}
              debianSupported={debianSupported} debianSelected={debianSelected} onDebianChange={onDebianChange} disabled={sending} />
          </>,
        }} />
      {(sending || !available) && <div className="composer-remote-note" role="status">
        {t(sending ? "chat.cloudSending" : "chat.cloudServerUnavailable")}
      </div>}
      {currentFailure && !sending && <div className="composer-remote-note composer-remote-error" role="alert">
          {currentFailure.error}{currentFailure.taskId && <div>{t("chat.cloudRetryTask", { id: currentFailure.taskId })}</div>}
          {currentFailure.checkWorker && <button type="button" className="block underline" onClick={() => {
            // Discard only the local retry key. Never cancel/delete a worker task.
            try { sessionStorage.removeItem(storageKey); } catch { /* private browsing */ }
            attempts.current.delete(targetKey);
            setFailure(null);
            setSelectedRuntimeKey(null);
          }}>{t("chat.cloudResetAttempt")}</button>}
      </div>}
    </div>
  );
}
