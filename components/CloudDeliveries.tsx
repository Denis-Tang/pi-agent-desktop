"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { formatAttachmentSize } from "@/lib/chat-attachments";
import type { DeliveriesResponse, DeliveryItem, LocalItemState } from "@/lib/cloud-delivery";
import { AtelierIcon } from "./AtelierIcon";
import { ModelPreview } from "./ModelPreview";
import type { WorkerTask } from "./worker-task-client";

const endpoint = "/api/cloud/deliveries";
const headers = { "x-pi-cloud": "status" };
const icons = { image: "picture", audio: "play", video: "play", model: "model", document: "document", other: "archive" } as const;
type Props = { serverId: string; taskId: string; taskState: WorkerTask["state"]; readOnly?: boolean };

export function needsDeliveryPoll(data: DeliveriesResponse) {
  return data.syncing || data.deliveries.some(({ items }) => Object.values(items).some((item) => item.state === "downloading"));
}

async function post(serverId: string, taskId: string, action: "sync" | "download" | "reveal", signal: AbortSignal, deliveryId?: string, path?: string) {
  const response = await fetch(endpoint, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, cache: "no-store",
    body: JSON.stringify({ serverId, taskId, action, deliveryId, path }), signal,
  });
  if (!response.ok) throw new Error("Delivery action failed");
}

function Preview({ item, src }: { item: DeliveryItem; src: string }) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  const label = item.title || item.path;
  const media = { src, "aria-label": label, onError: () => setFailed(true) };
  if (failed) return <p role="alert">{t("cloudDelivery.previewError")}</p>;
  switch (item.type) {
    // The delivery route serves local files only. Keep SVGs in image context.
    // eslint-disable-next-line @next/next/no-img-element
    case "image": return <img {...media} alt={label} />;
    case "video": return <video {...media} controls playsInline />;
    case "audio": return <audio {...media} controls />;
    case "model": return <ModelPreview src={src} label={label} />;
    default: return <a href={src} download>{t("cloudDelivery.download")}</a>;
  }
}

export function CloudDeliveries(props: Props) {
  return <DeliveryList key={`${props.serverId}:${props.taskId}`} {...props} />;
}

function DeliveryList({ serverId, taskId, taskState, readOnly }: Props) {
  const { t, locale } = useI18n();
  const [data, setData] = useState<DeliveriesResponse>();
  const [selected, select] = useState("");
  const [readError, setReadError] = useState(false);
  const [actionError, setActionError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [version, refresh] = useState(0);
  const pending = useRef<AbortController | null>(null);
  const active = taskState === "starting" || taskState === "running";
  const previousActive = useRef<boolean | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    let polling = false;
    async function read() {
      try {
        const response = await fetch(`${endpoint}?${new URLSearchParams({ serverId, taskId })}`, { headers, cache: "no-store", signal });
        if (!response.ok) throw new Error("Delivery read failed");
        const next: DeliveriesResponse = await response.json();
        if (signal.aborted) return;
        polling = needsDeliveryPoll(next);
        setData(next);
        setReadError(false);
      } catch {
        if (!signal.aborted) setReadError(true);
      }
      if (!signal.aborted && polling) timer = setTimeout(read, 1000);
    }
    // Defer dispatch until after Strict Mode's setup/cleanup cycle. A failed
    // sync must still let the user open files already saved on this machine.
    queueMicrotask(async () => {
      if (signal.aborted) return;
      const sync = previousActive.current === null || (previousActive.current && !active);
      previousActive.current = readOnly ? null : active;
      if (sync && !readOnly) {
        try {
          await post(serverId, taskId, "sync", signal);
          if (!signal.aborted) setActionError(false);
        } catch {
          if (!signal.aborted) setActionError(true);
        }
      }
      if (!signal.aborted) void read();
    });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [serverId, taskId, active, version, readOnly]);

  useEffect(() => () => pending.current?.abort(), []);
  async function act(action: "download" | "reveal", deliveryId: string, path?: string) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setActionError(false);
    try {
      await post(serverId, taskId, action, controller.signal, deliveryId, path);
      if (!controller.signal.aborted && action === "download") refresh((n) => n + 1);
    } catch {
      if (!controller.signal.aborted) setActionError(true);
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const time = (date: string) => new Date(date).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
  function status(local: LocalItemState, size: number) {
    if (local.state !== "downloading") return t(`cloudDelivery.${local.state}`);
    const percent = Math.min(100, Math.floor(local.received * 100 / Math.max(1, size)));
    return t("cloudDelivery.downloading", { percent });
  }
  return <section className="cloud-deliveries" aria-label={t("cloudDelivery.title")}>
    <div className="cloud-delivery-heading">
      <h3>{t("cloudDelivery.title")}</h3>
      <span role="status">{data?.syncing && t("cloudDelivery.syncing")}</span>
    </div>
    {data?.workerOutdated && <p role="status">{t("cloudDelivery.outdated")}</p>}
    {data?.offline && <p role="status">{data.lastSyncedAt
      ? t("cloudDelivery.offline", { time: time(data.lastSyncedAt) }) : t("cloudDelivery.noServer")}</p>}
    {(readError || actionError) && <p role="alert" className="worker-task-error">{t("cloudDelivery.error")}</p>}
    {data && !data.syncing && !data.deliveries.length && <p>{t("cloudDelivery.empty")}</p>}
    {data?.deliveries.map(({ manifest, items }) => <section key={manifest.id} className="cloud-delivery-group">
      <div className="cloud-delivery-heading">
        {manifest.title && <h4>{manifest.title}</h4>}
        <time dateTime={manifest.createdAt}>{time(manifest.createdAt)}</time>
        <span>{t(manifest.items.length === 1 ? "cloudDelivery.oneFile" : "cloudDelivery.files", { count: manifest.items.length })}</span>
        <button type="button" className="worker-task-button" disabled={busy} onClick={() => void act("reveal", manifest.id)}>
          <AtelierIcon kind="folder" size={14} />{t("cloudDelivery.reveal")}
        </button>
      </div>
      <ul>{manifest.items.map((item) => {
        const { path, type, size } = item;
        const local = Object.hasOwn(items, path) ? items[path] : { state: "remote" } as const;
        const saved = local.state === "saved";
        const manual = !item.auto && (local.state === "manual" || local.state === "failed");
        const src = `${endpoint}/file?${new URLSearchParams({ serverId, taskId, deliveryId: manifest.id, path })}`;
        const open = saved && selected === src;
        return <li key={path}>
          <button type="button" className="cloud-delivery-file" data-state={local.state}
            disabled={!saved && (readOnly || !manual || busy)} aria-expanded={saved ? open : undefined}
            onClick={() => manual ? void act("download", manifest.id, path) : select(open ? "" : src)}>
            <AtelierIcon kind={icons[type]} />
            <span className="cloud-delivery-name">{item.title && <strong>{item.title}</strong>}<bdi>{path}</bdi></span>
            <span>{formatAttachmentSize(size)}</span>
            <span aria-live="polite" className="cloud-delivery-state">{status(local, size)}</span>
            {manual && !readOnly ? <AtelierIcon kind="download" /> : saved && <AtelierIcon kind={open ? "up" : "down"} />}
          </button>
          {open && <div className="cloud-delivery-preview"><Preview item={item} src={src} /></div>}
        </li>;
      })}</ul>
      {manifest.skipped.length > 0 && <ul>
        {manifest.skipped.map(({ path, reason }, index) => <li className="cloud-delivery-skip" key={index}>
          <bdi>{path}</bdi><span>{t(`cloudDelivery.skipped.${reason}`)}</span>
        </li>)}
      </ul>}
      {!!manifest.skippedMore && <p className="cloud-delivery-skip">{t("cloudDelivery.skippedMore", { count: manifest.skippedMore })}</p>}
    </section>)}
  </section>;
}
