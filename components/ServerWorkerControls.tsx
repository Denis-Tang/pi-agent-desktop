import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import { compareVersions } from "@/lib/worker-chat";
import { MIN_PROJECT_WORKER_VERSION } from "@/lib/worker-projects";
import { WorkerProjects } from "./WorkerProjects";
import { ConfigButton } from "./SettingsUi";
import { useServerUsbLabels } from "./ServerUsbFields";
import type { HostIssue } from "@/lib/cloud-hosts";

export type ConnectionInfo = { sshIssue?: HostIssue["issue"]; rediscoveredAddress?: string };

export function connectionInfo(data: unknown): ConnectionInfo | null {
  if (!data || typeof data !== "object") return null;
  const { sshIssue, rediscoveredAddress } = data as Record<string, unknown>;
  if (sshIssue === "host-key" || sshIssue === "missing-alias" || sshIssue === "usb-setup"
    || sshIssue === "usb-device" || sshIssue === "usb-host-key-alias") return { sshIssue };
  return typeof rediscoveredAddress === "string" ? { rediscoveredAddress } : null;
}

// errorClassName lets a host other than Settings style the host-key alert as
// its own error (a security warning must never look like a muted hint).
export function ConnectionNote({ info, errorClassName = "settings-general-error" }: { info: ConnectionInfo | null; errorClassName?: string }) {
  const { t } = useI18n();
  const usbText = useServerUsbLabels();
  if (info?.sshIssue === "host-key") return <p role="alert" className={errorClassName}>{t("servers.hostKeyFailed")}</p>;
  if (info?.sshIssue === "missing-alias") return <p className="settings-option-hint">{t("servers.hostKeyAliasHint")}</p>;
  if (info?.sshIssue) return <p role="alert" className={errorClassName}>{usbText[info.sshIssue]}</p>;
  return info?.rediscoveredAddress
    ? <p className="settings-option-hint">{t("servers.rediscovered", { address: info.rediscoveredAddress })}</p>
    : null;
}

interface Authorization {
  authorized: boolean;
  models: string[];
}

interface WorkerStatus extends Authorization {
  installed: boolean;
  version?: string;
  github: boolean;
}

interface Login {
  url: string;
  loginId: string;
}

type WorkerRequest = { action: "probe" | "install" | "authStart" }
  | { action: "authFinish"; loginId: string; code: string };

function isAuthorization(data: unknown): data is Authorization {
  if (!data || typeof data !== "object") return false;
  const { authorized, models } = data as Partial<Authorization>;
  return typeof authorized === "boolean" && Array.isArray(models) && models.every(model => typeof model === "string");
}

function workerStatus(data: unknown): WorkerStatus {
  if (!isAuthorization(data)) throw new Error();
  const result = data as WorkerStatus;
  if (typeof result.installed !== "boolean" || typeof result.github !== "boolean"
    || (result.version !== undefined && typeof result.version !== "string")) throw new Error();
  return result;
}

function workerLogin(data: unknown): Login {
  const result = data as Partial<Login> | null;
  if (typeof result?.url !== "string" || typeof result.loginId !== "string" || !result.loginId) throw new Error();
  const url = new URL(result.url);
  if (url.origin !== "https://auth.openai.com" || url.pathname !== "/api/accounts/authorize"
    || url.username || url.password) throw new Error();
  return { loginId: result.loginId, url: url.href };
}

export function ServerWorkerControls({ serverId, disabled }: { serverId: string; disabled: boolean }) {
  const { t } = useI18n();
  const id = useId();
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState<WorkerRequest["action"] | null>(null);
  const [connection, setConnection] = useState<ConnectionInfo | null>(null);
  const [failed, setFailed] = useState<WorkerRequest["action"] | null>(null);
  const [status, setStatus] = useState<WorkerStatus | null>(null);
  const [login, setLogin] = useState<Login | null>(null);
  const [code, setCode] = useState("");
  useEffect(() => () => request.current?.abort(), []);

  async function send(body: WorkerRequest) {
    if (disabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(body.action);
    setFailed(null);
    setConnection(null);
    if (body.action === "authFinish") setCode("");
    try {
      const response = await fetch("/api/cloud/worker", {
        method: "POST", cache: "no-store", signal: controller.signal,
        headers: { "X-Pi-Cloud": "status", "Content-Type": "application/json" },
        body: JSON.stringify({ serverId, ...body }),
      });
      const data: unknown = await response.json();
      if (controller.signal.aborted) return;
      setConnection(connectionInfo(data));
      if (!response.ok) throw new Error();
      switch (body.action) {
        case "probe":
        case "install": {
          const next = workerStatus(data);
          setStatus(next);
          if (!next.installed || next.authorized) {
            setLogin(null);
            setCode("");
          }
          break;
        }
        case "authStart":
          setLogin(workerLogin(data));
          break;
        case "authFinish":
          if (!isAuthorization(data) || !data.authorized) throw new Error();
          setStatus(current => current && { ...current, authorized: data.authorized, models: data.models });
          setLogin(null);
          break;
      }
    } catch {
      if (!controller.signal.aborted) setFailed(body.action);
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(null);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = code.trim();
    if (login && value) void send({ action: "authFinish", loginId: login.loginId, code: value });
  }

  const busy = pending !== null;
  const blocked = busy || disabled;
  return (
    <section aria-labelledby={id}>
      <div className="servers-settings-heading">
        <h5 className="settings-option-title" id={id}>{t("servers.workerOps.title")}</h5>
        <div className="settings-action-group">
          <ConfigButton size="small" disabled={blocked} onClick={() => void send({ action: "probe" })}>
            {t(pending === "probe" ? "servers.workerOps.probing" : "servers.workerOps.probe")}
          </ConfigButton>
          {!login && (
            <ConfigButton size="small" disabled={blocked} onClick={() => void send({ action: "install" })}>
              {t(pending === "install" ? "servers.workerOps.installing" : "servers.workerOps.install")}
            </ConfigButton>
          )}
          {status?.installed && !login && (
            <ConfigButton size="small" disabled={blocked} onClick={() => void send({ action: "authStart" })}>
              {t(pending === "authStart" ? "servers.workerOps.starting" : status.authorized ? "servers.workerOps.reconnect" : "servers.workerOps.authorize")}
            </ConfigButton>
          )}
        </div>
      </div>
      <div aria-live="polite" aria-busy={busy}>
        <ConnectionNote info={connection} />
        {failed && !connection?.sshIssue && <p role="alert" className="settings-general-error">{t(`servers.workerOps.error.${failed}`)}</p>}
        {status && (
          <dl className="servers-settings-checks">
            <div>
              <dt>{t("servers.workerOps.title")}</dt>
              <dd data-available={status.installed}>{status.installed
                ? t(status.version ? "servers.workerOps.version" : "servers.workerOps.installed", { version: status.version ?? "" })
                : t("servers.workerOps.notInstalled")}</dd>
            </div>
            <div>
              <dt>GitHub</dt>
              <dd data-available={status.github}>{t(status.github ? "servers.workerOps.authorized" : "servers.workerOps.notAuthorized")}</dd>
            </div>
            <div>
              <dt>ChatGPT</dt>
              <dd data-available={status.authorized}>{t(status.authorized ? "servers.workerOps.authorized" : "servers.workerOps.notAuthorized")}</dd>
            </div>
          </dl>
        )}
      </div>
      {status?.authorized && status.models.length > 0 && (
        <details className="settings-option-hint">
          <summary>{t("servers.workerOps.models", { count: status.models.length })}</summary>
          <ul>{status.models.map(model => <li key={model}><code>{model}</code></li>)}</ul>
        </details>
      )}
      {status?.installed && (compareVersions(status.version ?? "", MIN_PROJECT_WORKER_VERSION) >= 0
        ? <WorkerProjects serverId={serverId} disabled={blocked} />
        : <p className="settings-option-hint">{t("projects.upgrade", { version: MIN_PROJECT_WORKER_VERSION })}</p>)}
      {login && (
        <form className="oauth-paste-panel" onSubmit={submit} autoComplete="off">
          <p className="oauth-paste-message">{t("servers.workerOps.pasteHint")}</p>
          <p className="oauth-paste-hint">
            <a href={login.url} target="_blank" rel="noopener noreferrer">{t("servers.workerOps.open")}</a>
          </p>
          <label className="settings-option-hint" htmlFor={`${id}-callback`}>{t("servers.workerOps.callback")}</label>
          <input id={`${id}-callback`} type="password" className="servers-settings-input is-mono" value={code} maxLength={16384}
            onChange={event => setCode(event.target.value)} disabled={blocked} autoComplete="off" autoCapitalize="off" spellCheck={false} required />
          <div className="settings-action-group">
            <ConfigButton variant="primary" size="small" type="submit" disabled={blocked || !code.trim()}>
              {t(pending === "authFinish" ? "servers.workerOps.finishing" : "servers.workerOps.finish")}
            </ConfigButton>
            <ConfigButton size="small" disabled={blocked} onClick={() => { setLogin(null); setCode(""); setFailed(null); }}>
              {t("servers.workerOps.close")}
            </ConfigButton>
          </div>
        </form>
      )}
    </section>
  );
}
