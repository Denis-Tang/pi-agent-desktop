"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { subscribeAppEvents } from "@/lib/app-event-stream";
import type { Activity, ActivityDetail } from "@/lib/background-activity";
import type { SessionInfo } from "@/lib/types";
import { AtelierIcon } from "./AtelierIcon";
import { describeActivity, projectLabel, sessionTitle } from "./tasks/tasks-helpers";

const kinds = ["all", "shell", "session", "agent"] as const;
const icons = { shell: "terminal", session: "chat", agent: "agent" } as const;
interface Props {
  sessions: SessionInfo[];
  currentId?: string;
  onOpenSession?: (id: string) => void;
  onRetry?: (text: string) => void;
}

function elapsed(item: Activity, now: number) {
  const seconds = Math.max(0, Math.floor(((item.finishedAt ?? now) - item.startedAt) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function BackgroundActivity({ sessions, currentId, onOpenSession, onRetry }: Props) {
  const { t } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [items, setItems] = useState<Activity[]>([]);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<typeof kinds[number]>("all");
  const [recent, setRecent] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [now, setNow] = useState(0);
  const [notice, setNotice] = useState<Activity>();
  const previousHistory = useRef<Set<string> | null>(null);

  useEffect(() => subscribeAppEvents({ onFrame(frame) {
    if (frame.type !== "running" || !frame.activity) return;
    const next = frame.activity.filter(row => row.kind !== "session" || row.owner !== currentId);
    // Settlement can publish an idle frame before the final result. Compare
    // completed IDs, not the previous live set, and never toast initial history.
    const completed = next.filter(row => row.finishedAt);
    const known = previousHistory.current;
    const finished = known && completed.find(row => !known.has(row.id));
    if (finished) setNotice(finished);
    previousHistory.current = new Set(completed.map(row => row.id));
    setItems(next);
  } }), [currentId]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  const active = items.filter(row => !row.finishedAt);
  const history = items.filter(row => row.finishedAt);
  const rows = recent ? history : active.filter(row => tab === "all" || row.kind === tab);
  const item = items.find(row => row.id === selected);
  const visible = items.length > 0 || open;
  const group = (key: typeof kinds[number]) => key === "shell" ? "Shell" : t(`activity.${key}`);
  const owner = (row: Activity) => sessions.find(s => s.id === row.owner);
  const title = (row: Activity) => {
    const session = owner(row);
    return row.label || (session && sessionTitle(session)) || t("chat.untitledSession");
  };
  const source = (row: Activity) => {
    const session = owner(row);
    const project = session && projectLabel(session, t("sidebar.chats"));
    if (row.kind === "session") return project || group(row.kind);
    const location = row.owner === currentId ? t("activity.current") : (session && sessionTitle(session)) || project;
    return [group(row.kind), location].filter(Boolean).join(" · ");
  };
  const status = (row: Activity) => t(`tasks.calendar.status.${row.status}`);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  const show = (row?: Activity) => {
    setSelected(row?.id);
    setTab("all");
    setRecent(!!row);
    setNotice(undefined);
    setNow(Date.now());
    setOpen(true);
  };

  useLayoutEffect(() => {
    const button = trigger.current, dialog = panel.current;
    if (!open || !button || !dialog) return;
    function place() {
      if (!button || !dialog) return;
      const anchor = button.getBoundingClientRect();
      const top = button.closest(".chat-input-shell")?.querySelector(".chat-composer")?.getBoundingClientRect().top ?? anchor.top;
      const above = top >= Math.min(300, innerHeight / 2);
      const bottom = above ? innerHeight - top + 8 : 8;
      dialog.style.bottom = `${bottom}px`;
      dialog.style.maxHeight = `${above ? top - 16 : innerHeight - anchor.bottom - 16}px`;
      dialog.style.left = `${Math.max(8, Math.min(innerWidth - dialog.offsetWidth - 8, anchor.right - dialog.offsetWidth))}px`;
    }
    place();
    dialog.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    observer.observe(button.closest(".chat-input-shell") ?? button);
    const outside = (event: PointerEvent) => {
      if (!dialog.contains(event.target as Node) && !button.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.focus();
    };
    const timer = setInterval(() => setNow(Date.now()), 1000);
    window.addEventListener("resize", place);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      observer.disconnect();
      clearInterval(timer);
      window.removeEventListener("resize", place);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open]);

  if (!visible) return null;
  const summary = kinds.slice(1).map(kind => `${group(kind)} ${active.filter(row => row.kind === kind).length}`).join(" · ");
  return <>
    <button ref={trigger} type="button" className="native-toolbar-button activity-trigger" title={summary}
      aria-label={`${t("activity.title")} · ${summary}`} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => open ? close() : show()}>
      <span className="activity-dot" data-status={notice?.status ?? (active.length ? "running" : "idle")} />
      <span className="activity-caption">{t("activity.button")}</span>{active.length}
      <AtelierIcon kind="down" size={11} open={open} />
    </button>
    {notice && !open && <button type="button" className="activity-notice app-menu" onClick={() => show(notice)}>
      <span role="status">{title(notice)} · {status(notice)}</span><AtelierIcon kind="right" size={12} />
    </button>}
    {open && createPortal(<div ref={panel} id={id} role="dialog" aria-label={t("activity.title")} tabIndex={-1}
      className="app-menu native-popover activity-panel" onKeyDown={e => e.stopPropagation()}>
      <div className="activity-heading">
        {selected || recent ? <button type="button" aria-label={t("activity.back")} onClick={() => selected ? setSelected(undefined) : setRecent(false)}>
          <AtelierIcon kind="back" size={16} /></button> : <AtelierIcon kind="stats" size={16} />}
        <strong>{item ? group(item.kind) : t(recent ? "activity.recent" : "activity.title")}</strong>
        {!selected && !recent && <small>{t("activity.count", { count: active.length })}</small>}
        <button type="button" aria-label={t("i18n.close")} onClick={close}><AtelierIcon kind="close" size={14} /></button>
      </div>
      {selected ? item ? <Detail key={`${item.id}:${item.status}`} item={item} name={title(item)} source={source(item)}
        state={`${status(item)} · ${elapsed(item, now)}`} current={currentId === item.owner}
        onOpen={onOpenSession && (target => { close(); onOpenSession(target); })}
        onRetry={onRetry && (() => { close(); onRetry(t("activity.retryText", { name: title(item) })); })}
        canStop={item.kind !== "session" || !active.some(row => row.owner === item.owner && row.kind === "shell")} />
        : <p className="activity-empty">{t("activity.stale")}</p> : <>
        {!recent && <div className="activity-tabs">
          {kinds.map(kind => <button type="button" key={kind} aria-pressed={kind === tab} onClick={() => setTab(kind)}>
            {group(kind)} {kind === "all" ? active.length : active.filter(row => row.kind === kind).length}
          </button>)}
        </div>}
        <div className="activity-list" key={recent ? "history" : tab} style={{ height: Math.max(1, Math.min(5, recent ? history.length : active.length)) * 63 + 10 }}>
          {rows.length === 0 && <p className="activity-empty">{t("activity.empty")}</p>}
          {rows.map(row => <button type="button" key={row.id} className="activity-row" onClick={() => setSelected(row.id)}>
            <span className="activity-icon"><AtelierIcon kind={icons[row.kind]} size={17} /></span>
            <span className="activity-copy"><bdi title={title(row)}>{title(row)}</bdi><small title={source(row)}>{source(row)}</small></span>
            <span className="activity-state" data-status={row.status}>{status(row)}<small>{elapsed(row, now)}</small></span>
            <AtelierIcon kind="right" size={11} />
          </button>)}
        </div>
        {!recent && <div className="activity-footer"><button type="button" onClick={() => setRecent(true)}>
          <AtelierIcon kind="clock" size={14} />{t("activity.recent")} {history.length}
        </button></div>}
      </>}
    </div>, document.body)}
  </>;
}

function Detail({ item, name, source, state, current, onOpen, onRetry, canStop }: {
  item: Activity; name: string; source: string; state: string; current: boolean;
  onOpen?: (id: string) => void; onRetry?: () => void; canStop: boolean;
}) {
  const { t } = useI18n();
  const [detail, setDetail] = useState<ActivityDetail>();
  const [confirm, setConfirm] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState(false);
  const stoppable = canStop && detail?.canStop !== false && !error;
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const response = await fetch(`/api/agent/tasks?activity=${encodeURIComponent(item.id)}`, { signal: controller.signal });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (controller.signal.aborted) return;
        setDetail(data);
        if (!item.finishedAt) timer = setTimeout(load, 2500);
      } catch { if (!controller.signal.aborted) setError(true); }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [item.id, item.finishedAt]);
  async function stop() {
    setStopping(true);
    try {
      const response = await fetch("/api/agent/tasks", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "stop", id: item.id }),
      });
      if (!response.ok) throw new Error();
    } catch { setError(true); setStopping(false); }
  }
  return <div className="activity-detail">
    <strong>{name}</strong><small>{source}</small><p>{state}</p>
    {detail?.command && <pre>{detail.command}</pre>}
    {detail?.waiting ? t("tasks.waiting") : detail?.step && describeActivity(detail.step, t)}
    {detail?.exitCode != null && <p>{t("chat.shellCompletionExit", { code: detail.exitCode })}</p>}
    {detail?.output && <><small>{t("activity.tail")}</small><pre>{detail.output}</pre></>}
    {error && <p role="alert">{t("activity.stale")}</p>}
    {confirm && stoppable && <p>{t(item.kind === "session" ? "activity.confirmSession" : "activity.confirm", { name })}</p>}
    <div className="activity-actions">
      {confirm && stoppable ? <button type="button" disabled={stopping} onClick={() => setConfirm(false)}>{t("i18n.cancel")}</button> : <>
        {onOpen && !current && <button type="button" onClick={() => onOpen(item.owner)}>{t("activity.open")}</button>}
        {onOpen && item.child && <button type="button" onClick={() => onOpen(item.child!)}>{t("activity.child")}</button>}
        {current && onRetry && (item.status === "failed" || item.status === "aborted") &&
          <button type="button" onClick={onRetry}>{t("activity.retry")}</button>}
      </>}
      {!item.finishedAt && stoppable && <button type="button" className="activity-stop" disabled={stopping}
        onClick={() => confirm ? void stop() : setConfirm(true)}>{t("chat.stop")}{confirm ? "" : "…"}</button>}
    </div>
  </div>;
}
