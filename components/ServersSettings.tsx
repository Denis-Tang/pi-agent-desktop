"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { cloudControllerIssueLabel, cloudStatusChecks, isCloudStatus, type CloudStatus } from "@/lib/cloud-status";
import { ChatConfirmDialog } from "./ChatConfirmDialog";
import { connectionInfo, ConnectionNote, ServerWorkerControls, type ConnectionInfo } from "./ServerWorkerControls";
import { ConfigButton, ConfigSwitch } from "./SettingsUi";
import { AppSelect } from "./AppSelect";
import { ServerUsbFields, useServerUsbLabels } from "./ServerUsbFields";
import type { Server as ServerConfig } from "@/lib/cloud-hosts";

interface ServerList {
  servers: ServerConfig[];
  revision: string;
}

type Draft = Pick<ServerConfig, "name" | "sshHost"> & {
  id?: string; transport: "ssh" | "usb"; usbDevice: string; usbPort: string;
};
type FieldErrors = Partial<Record<"name" | "sshHost", string>>;

const serversUrl = "/api/cloud/servers";
const headers = { "X-Pi-Cloud": "status" };
const sshAlias = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;

async function readServerList(response: Response): Promise<ServerList> {
  if (!response.ok) throw new Error("Server list unavailable");
  const data = await response.json() as ServerList | null;
  if (typeof data?.revision !== "string" || !Array.isArray(data.servers) || !data.servers.every(row =>
    typeof row?.id === "string" && typeof row.name === "string" && typeof row.sshHost === "string" && typeof row.enabled === "boolean"
      && (row.transport === undefined || row.transport === "ssh" || (row.transport === "usb"
        && /^[a-f0-9]{64}$/.test(row.usb?.device) && Number.isInteger(row.usb?.port))),
  )) throw new Error("Invalid server list");
  return data;
}

function validateDraft(draft: Draft, servers: ServerConfig[]): FieldErrors {
  const errors: FieldErrors = {};
  const name = draft.name.trim();
  if (!name || name.length > 48 || /[\p{Cc}\p{Cf}]/u.test(name)) errors.name = "servers.nameInvalid";
  else if (servers.some(server => server.id !== draft.id && server.name.toLowerCase() === name.toLowerCase())) errors.name = "servers.nameDuplicate";
  const { sshHost } = draft;
  if (sshAlias.exec(sshHost)?.[0] !== sshHost) errors.sshHost = "servers.hostInvalid";
  else if (servers.some(server => server.id !== draft.id && server.sshHost.toLowerCase() === sshHost.toLowerCase())) errors.sshHost = "servers.hostDuplicate";
  return errors;
}

function ServerConnectionTest({ server, children }: { server: ServerConfig; children: ReactNode }) {
  const { t } = useI18n();
  const id = useId();
  const [connection, setConnection] = useState<ConnectionInfo | null>(null);
  const [result, setResult] = useState<CloudStatus | "testing" | "error" | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const testConnection = async () => {
    if (!server.enabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setResult("testing");
    setConnection(null);
    try {
      // Worker SSH is independent of the legacy controller's readiness checks.
      const probeReply = await fetch("/api/cloud/worker", {
        method: "POST", cache: "no-store", signal: controller.signal,
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "probe", serverId: server.id }),
      }).then(async response => ({ ok: response.ok, info: connectionInfo(await response.json()) })).catch(() => null);
      if (controller.signal.aborted) return;
      const probe = probeReply?.info ?? null;
      setConnection(probe);
      if (probe?.sshIssue) {
        setResult(null);
        return;
      }
      if (server.transport === "usb") {
        // Legacy Debian/VPN checks use a separate controller, not USB.
        setResult(probeReply?.ok ? { online: true, worker: false, vpn: false, debian: false, docker: false } : "error");
        return;
      }
      const response = await fetch(`/api/cloud/status?server=${encodeURIComponent(server.id)}`, {
        headers, cache: "no-store", signal: controller.signal,
      });
      if (!response.ok) throw new Error("Test unavailable");
      const status: unknown = await response.json();
      if (!isCloudStatus(status)) throw new Error("Invalid status");
      if (!controller.signal.aborted) setResult(status);
    } catch {
      if (!controller.signal.aborted) setResult("error");
    } finally {
      request.current = null;
    }
  };

  const status = result && typeof result === "object" ? result : null;
  const controllerIssue = cloudControllerIssueLabel(status?.controllerIssue);
  return (
    <>
      <div className="settings-action-group">
        <ConfigButton size="small" onClick={() => void testConnection()} disabled={!server.enabled || result === "testing"}
          aria-describedby={server.enabled ? undefined : id}>
          {t(result === "testing" ? "servers.testing" : "servers.test")}
        </ConfigButton>
        {children}
      </div>
      {!server.enabled && <p id={id} className="settings-option-hint">{t("servers.testDisabled")}</p>}
      <div aria-live="polite" aria-busy={result === "testing"}>
        <ConnectionNote info={connection} />
        {result === "error" && <p className="settings-general-error">{t("servers.testError")}</p>}
        {controllerIssue && <p className="settings-general-error">{t(controllerIssue)}</p>}
        {status && !controllerIssue && (
          <dl className="servers-settings-checks">
            {cloudStatusChecks.filter(check => server.transport !== "usb" || check === "online").map(check => (
              <div key={check}>
                <dt>{t(`servers.status.${check}`)}</dt>
                <dd data-available={status[check]}>{t(check === "online"
                  ? status.online ? "servers.sshUp" : "servers.sshDown"
                  : check === "vpn" ? status.vpn ? "servers.verified" : "servers.notVerified"
                    : status[check] ? "servers.ready" : "servers.notReady")}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </>
  );
}

export function ServersSettings({ active }: { active: boolean }) {
  const { t } = useI18n();
  const usbText = useServerUsbLabels();
  const id = useId();
  const [list, setList] = useState<ServerList | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [usbErrors, setUsbErrors] = useState({ device: false, port: false });
  const [remove, setRemove] = useState<ServerConfig | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const hostInput = useRef<HTMLInputElement>(null);
  const editorOpener = useRef<HTMLButtonElement | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const editing = draft !== null;

  useEffect(() => {
    const controller = new AbortController();
    void fetch(serversUrl, { headers, cache: "no-store", signal: controller.signal })
      .then(readServerList)
      .then(next => { if (!controller.signal.aborted) setList(next); })
      .catch(() => { if (!controller.signal.aborted) setLoadFailed(true); });
    return () => controller.abort();
  }, [attempt]);

  useEffect(() => {
    if (editing && active) nameInput.current?.focus();
  }, [active, editing]);

  function reloadList() {
    setList(null);
    setLoadFailed(false);
    setAttempt(value => value + 1);
  }

  function openEditor(opener: HTMLButtonElement, server?: ServerConfig) {
    editorOpener.current = opener;
    setError(null);
    setFieldErrors({});
    setUsbErrors({ device: false, port: false });
    setDraft({ id: server?.id, name: server?.name ?? "", sshHost: server?.sshHost ?? "",
      transport: server?.transport ?? "ssh", usbDevice: server?.usb?.device ?? "", usbPort: String(server?.usb?.port ?? 18022) });
  }

  function closeEditor() {
    setDraft(null);
    // The opener may still be disabled until React commits the saved list.
    requestAnimationFrame(() => (editorOpener.current ?? addButton.current)?.focus({ preventScroll: true }));
  }

  async function saveServers(servers: ServerConfig[], onSaved?: () => void) {
    if (!list || saving) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(serversUrl, {
        method: "PUT", cache: "no-store", headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ revision: list.revision, servers }),
      });
      if (response.status === 409) {
        setDraft(null);
        setRemove(null);
        setError("servers.conflict");
        reloadList();
        return;
      }
      if (response.status === 400) {
        setError("servers.invalidFields");
        return;
      }
      setList(await readServerList(response));
      onSaved?.();
      window.dispatchEvent(new Event("pi:cloud-servers-changed"));
    } catch {
      setError("servers.saveError");
    } finally {
      setSaving(false);
    }
  }

  function submitEditor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !list || saving) return;
    const errors = validateDraft(draft, list.servers);
    setFieldErrors(errors);
    setError(null);
    if (errors.name || errors.sshHost) {
      (errors.name ? nameInput : hostInput).current?.focus();
      return;
    }
    const port = Number(draft.usbPort);
    if (draft.transport === "usb") {
      const usbErrors = { device: !draft.usbDevice, port: !/^\d{1,5}$/.test(draft.usbPort) || port < 1 || port > 65535 };
      setUsbErrors(usbErrors);
      if (usbErrors.device || usbErrors.port) return;
    }
    const { name, sshHost, transport, usbDevice } = draft;
    function fields(id: string, enabled: boolean): ServerConfig {
      const base = { name: name.trim(), sshHost, id, enabled };
      return transport === "usb" ? { ...base, transport, usb: { device: usbDevice, port } } : base;
    }
    if (draft.id) {
      void saveServers(list.servers.map(server => server.id === draft.id ? fields(server.id, server.enabled) : server), closeEditor);
    } else {
      try {
        void saveServers([...list.servers, fields(crypto.randomUUID(), true)], closeEditor);
      } catch {
        setError("servers.saveError");
      }
    }
  }

  const errorMessage = error && t(error);
  return (
    <div className="settings-general servers-settings">
      <h2 className="settings-general-title">{t("settings.servers")}</h2>
      <p className="settings-general-description">{t("servers.intro")}</p>
      <section className="settings-general-section" aria-labelledby={`${id}-nodes`}>
        <div className="servers-settings-heading">
          <h3 id={`${id}-nodes`} className="settings-general-heading">{t("servers.nodes")}</h3>
          <ConfigButton ref={addButton} size="small" disabled={!list || saving || editing} onClick={event => openEditor(event.currentTarget)}>
            {t("servers.add")}
          </ConfigButton>
        </div>
        {!list && !loadFailed && <p role="status" className="settings-option-hint">{t("servers.loading")}</p>}
        {loadFailed && <div className="settings-action-group">
          <p role="alert" className="settings-general-error">{t("servers.loadError")}</p>
          <ConfigButton size="small" onClick={reloadList}>{t("common.retry")}</ConfigButton>
        </div>}
        {!draft && !remove && errorMessage && <p role="alert" className="settings-general-error">{errorMessage}</p>}
        {draft && (
          <form className="settings-option-list servers-settings-editor" aria-labelledby={`${id}-edit`} onSubmit={submitEditor} noValidate>
            <h4 id={`${id}-edit`} className="settings-option-title">{t(draft.id ? "servers.editTitle" : "servers.add")}</h4>
            <p className="settings-option-hint">{t("servers.setup", { config: "~/.ssh/config", command: "ssh dev-box" })}</p>
            <label>
              {t("servers.name")}
              <input ref={nameInput} className="servers-settings-input" autoComplete="off" required
                value={draft.name} readOnly={saving} aria-invalid={Boolean(fieldErrors.name)}
                aria-describedby={fieldErrors.name ? `${id}-name-error` : undefined}
                onChange={event => { setDraft({ ...draft, name: event.target.value }); setFieldErrors({ ...fieldErrors, name: undefined }); setError(null); }} />
            </label>
            {fieldErrors.name && <p id={`${id}-name-error`} role="alert" className="settings-general-error">{t(fieldErrors.name)}</p>}
            <label>
              {t("servers.sshHost")}
              <input ref={hostInput} className="servers-settings-input is-mono" autoComplete="off" autoCapitalize="off" spellCheck={false} required
                value={draft.sshHost} readOnly={saving} aria-invalid={Boolean(fieldErrors.sshHost)}
                aria-describedby={`${id}-host-hint${fieldErrors.sshHost ? ` ${id}-host-error` : ""}`}
                onChange={event => { setDraft({ ...draft, sshHost: event.target.value }); setFieldErrors({ ...fieldErrors, sshHost: undefined }); setError(null); }} />
            </label>
            <p id={`${id}-host-hint`} className="settings-option-hint">{t("servers.hostHint")}</p>
            {fieldErrors.sshHost && <p id={`${id}-host-error`} role="alert" className="settings-general-error">{t(fieldErrors.sshHost)}</p>}
            <label htmlFor={`${id}-transport`}>{usbText.transport}</label>
            <AppSelect id={`${id}-transport`} aria-label={usbText.transport} value={draft.transport} disabled={saving}
              options={[{ value: "ssh", label: usbText.ssh }, { value: "usb", label: usbText.usb }]}
              onValueChange={value => { setDraft({ ...draft, transport: value === "usb" ? "usb" : "ssh" }); setError(null); }} />
            {draft.transport === "usb" && <ServerUsbFields id={id} device={draft.usbDevice} port={draft.usbPort} disabled={saving}
              choiceError={usbErrors.device} portError={usbErrors.port}
              onDevice={usbDevice => { setDraft({ ...draft, usbDevice }); setUsbErrors({ ...usbErrors, device: false }); setError(null); }}
              onPort={usbPort => { setDraft({ ...draft, usbPort }); setUsbErrors({ ...usbErrors, port: false }); setError(null); }} />}
            {errorMessage && <p role="alert" className="settings-general-error">{errorMessage}</p>}
            <div className="settings-action-group">
              <ConfigButton variant="primary" type="submit" disabled={saving}>{t(saving ? "servers.saving" : "servers.save")}</ConfigButton>
              <ConfigButton disabled={saving} onClick={() => { setError(null); closeEditor(); }}>{t("servers.cancel")}</ConfigButton>
            </div>
          </form>
        )}
        {list && (list.servers.length === 0
          ? <p className="settings-option-hint">{t("servers.empty")}</p>
          : <ul className="settings-option-list servers-settings-list">
            {list.servers.map(server => (
              <li className="settings-option servers-settings-row" key={server.id}>
                <div className="servers-settings-heading">
                  <div className="settings-option-text">
                    <h4 className="settings-option-title">{server.name}</h4>
                    <code className="settings-option-hint">{server.sshHost}</code>
                    {server.transport === "usb" && <span className="settings-option-hint"> · {usbText.usb}</span>}
                  </div>
                  <div className="servers-settings-switch">
                    <span className="settings-option-hint">{t(server.enabled ? "servers.enabled" : "servers.disabled")}</span>
                    <ConfigSwitch checked={server.enabled} disabled={saving || editing}
                      label={t("servers.enabledFor", { name: server.name })}
                      onChange={enabled => void saveServers(list.servers.map(item => item.id === server.id ? { ...item, enabled } : item))} />
                  </div>
                </div>
                <ServerConnectionTest key={`${server.sshHost}/${server.enabled}/${server.usb?.device}/${server.usb?.port}`} server={server}>
                  <ConfigButton size="small" disabled={saving || editing} onClick={event => openEditor(event.currentTarget, server)}>{t("servers.edit")}</ConfigButton>
                  <ConfigButton variant="ghost" size="small" disabled={saving || editing} onClick={() => { setError(null); setRemove(server); }}>{t("servers.remove")}</ConfigButton>
                </ServerConnectionTest>
                {server.enabled && <ServerWorkerControls key={`${server.sshHost}/${server.usb?.device}/${server.usb?.port}`}
                  serverId={server.id} disabled={saving || editing || remove !== null} />}
              </li>
            ))}
          </ul>)}
      </section>
      <p className="settings-general-description servers-settings-note">{t("servers.workspace")}</p>
      {active && list && remove && createPortal(
        <ChatConfirmDialog title={t("servers.removeTitle")} subject={remove.name} body={t("servers.removeBody")}
          confirmLabel={t("servers.remove")} cancelLabel={t("servers.cancel")} danger busy={saving} error={errorMessage}
          onCancel={() => { setError(null); setRemove(null); }}
          onConfirm={() => void saveServers(list.servers.filter(server => server.id !== remove.id), () => {
            setRemove(null);
            requestAnimationFrame(() => addButton.current?.focus({ preventScroll: true }));
          })} />,
        document.body,
      )}
    </div>
  );
}
