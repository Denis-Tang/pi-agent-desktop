"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useEnterSendMode } from "@/hooks/useEnterSendMode";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { isImeComposing } from "@/lib/ime";
import type { ModelsData } from "@/lib/models-cache";
import { CloudEnvironmentMenu, ComposerWorkLocation, type CloudLocationPicker, type RemoteTarget } from "./ComposerWorkLocation";
import { ModelSelector, type ModelSelectorOption } from "./ModelSelector";
import { NewSessionWelcome } from "./NewSessionWelcome";
import { AtelierIcon } from "./AtelierIcon";

// Models run on the desktop. Keep this choice separate from the parked local composer.
function useRemoteModels(refreshKey?: number) {
  const [options, setOptions] = useState<ModelSelectorOption[] | null>();
  const [selection, setSelection] = useState<ModelsData["defaultModel"]>(null);
  const [defaultModel, setDefaultModel] = useState<ModelsData["defaultModel"]>(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetch("/api/models?cloud=1", { signal }).then(async (response) => {
      if (!response.ok) throw new Error(response.statusText);
      const data: ModelsData = await response.json();
      if (signal.aborted) return;
      const choices = data.modelList.map(({ id, name, provider, providerName }) => ({ modelId: id, name, provider, providerName }));
      setOptions(!choices.length && data.modelError ? null : choices);
      setDefaultModel(data.defaultModel);
    }).catch(() => { if (!signal.aborted) setOptions(null); });
    return () => controller.abort();
  }, [refreshKey]);
  const wanted = selection ?? defaultModel;
  const model = options?.find(({ provider, modelId }) => provider === wanted?.provider && modelId === wanted.modelId) ?? null;
  return { options, model, setSelection };
}

export function RemoteComposer({ picker, target, available, modelsRefreshKey, onCreated }: {
  picker: CloudLocationPicker;
  target: RemoteTarget;
  available: boolean;
  modelsRefreshKey?: number;
  onCreated?: (session: { sessionId: string; cwd: string }, message: string) => void;
}) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const enterSendMode = useEnterSendMode();
  const hintId = useId();
  const { options, model, setSelection } = useRemoteModels(modelsRefreshKey);
  const [message, setMessage] = useState("");
  const [selectedRuntimeKey, setSelectedRuntimeKey] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{ targetKey: string; error: string; taskId?: string; recover?: boolean; checkWorker?: boolean } | null>(null);
  const sendingRef = useRef(false);
  const mounted = useRef(false);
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
  const prompt = message.trim();
  const canSend = Boolean(onCreated && debianSelected && model && prompt && !sending);
  const currentFailure = failure?.targetKey === targetKey ? failure : null;
  const storageKey = `pi:cloud-pending:${targetKey}`;

  const send = async () => {
    if (!canSend || !onCreated || !model || sendingRef.current) return;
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
        body: JSON.stringify({ serverId, repo, base, runtime: "debian", provider: model.provider, modelId: model.modelId, message: prompt, requestId, ...(currentFailure?.recover ? { recover: true } : {}) }),
      });
      const data = await response.json() as { sessionId?: unknown; cwd?: unknown; error?: unknown; task?: unknown; recover?: boolean; checkWorker?: boolean } | null;
      if (response.ok && typeof data?.sessionId === "string" && data.sessionId && typeof data.cwd === "string" && data.cwd) {
        try {
          if (sessionStorage.getItem(storageKey) === requestId) sessionStorage.removeItem(storageKey);
        } catch { /* private browsing */ }
        attempts.current.delete(targetKey);
        result = { sessionId: data.sessionId, cwd: data.cwd };
      } else if (mounted.current) {
        const taskId = typeof data?.task === "string" && data.task ? data.task : currentFailure?.taskId;
        setFailure({ targetKey, checkWorker: data?.checkWorker === true, recover: data?.recover === true, error: data?.recover ? t("chat.cloudRecoverHint")
          : typeof data?.error === "string" && data.error ? data.error : t("chat.cloudSendFailed"), taskId });
      }
    } catch {
      if (mounted.current) setFailure({ targetKey, error: t("chat.cloudSendFailed"), taskId: currentFailure?.taskId });
    }
    if (!mounted.current) return;
    if (result) {
      // Open the existing session; the cloud endpoint already accepted the prompt.
      onCreated(result, prompt);
    } else {
      sendingRef.current = false;
      setSending(false);
    }
  };

  return (
    <div className="chat-window chat-content composer-remote-preview">
      <NewSessionWelcome cwd={target.repo} isChat={false} remote />
      <form className="composer-remote-shell" onSubmit={(event) => { event.preventDefault(); void send(); }} aria-busy={sending}>
        <div className="composer-location-bar">
          <ComposerWorkLocation {...picker} selected={target} disabled={sending} choose={(next) => {
            if (sendingRef.current) return;
            if (next?.server.id !== serverId || next.repo !== repo || next.branch !== base) setSelectedRuntimeKey(null);
            picker.choose(next);
          }} />
        </div>
        <div className="chat-composer composer-remote-editor">
          <textarea className="composer-remote-textarea" rows={2} maxLength={200_000} aria-label={t("chat.cloudPrompt")}
            aria-describedby={hintId} placeholder={t("chat.cloudPrompt")} value={message} readOnly={sending}
            onChange={(event) => setMessage(event.target.value)} onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.altKey || isImeComposing(event)) return;
              const withModifier = event.ctrlKey || event.metaKey;
              if (!(isMobile || enterSendMode === "ctrlEnter" ? withModifier : !withModifier)) return;
              event.preventDefault();
              if (!event.repeat) void send();
            }} />
          <button type="submit" className="native-primary-button composer-send-button" disabled={!canSend}
            aria-label={t(currentFailure?.recover ? "chat.cloudRecover" : currentFailure ? "chat.cloudRetrySend" : "chat.send")}>
            <AtelierIcon kind="send" size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="chat-composer-controls composer-remote-controls">
          <ModelSelector options={options ?? []} value={model} disabled={sending || !options?.length}
            emptyLabel={t(options === undefined ? "i18n.loading" : options === null ? "chat.modelError" : options.length ? "chat.selectModel" : "chat.noModels")}
            onChange={(provider, modelId) => setSelection({ provider, modelId })} />
          <CloudEnvironmentMenu key={JSON.stringify([targetKey, available, picker.catalog?.revision])} serverId={available ? serverId : undefined}
            debianSupported={debianSupported} debianSelected={debianSelected} onDebianChange={onDebianChange} disabled={sending} />
        </div>
        <p id={hintId} className="composer-remote-note">{t("chat.cloudTrustWarning")}</p>
        <div className="composer-remote-note" role="status">
          {sending ? t("chat.cloudSending") : !available ? t("chat.cloudServerUnavailable") : !debianSelected ? t("chat.cloudChooseDebian") : null}
        </div>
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
      </form>
    </div>
  );
}
