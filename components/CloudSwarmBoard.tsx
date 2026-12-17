"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { AtelierIcon } from "./AtelierIcon";

interface Board {
  active: boolean;
  members: { name: string; status: string; task: string; sessionId?: string }[];
  posts: { from: string; text: string }[];
}

const states = {
  starting: "agentSwitcher.status.starting", queued: "agentSwitcher.status.queued",
  running: "agentSwitcher.status.running", completed: "agentSwitcher.status.completed",
  failed: "agentSwitcher.status.failed", aborted: "agentSwitcher.status.aborted",
  interrupted: "agentSwitcher.status.interrupted", waiting: "swarm.waiting",
} as const;

export function CloudSwarmBoard({ sessionId, running, onOpenSession }: {
  sessionId: string; running: boolean; onOpenSession?: (id: string) => void;
}) {
  const { t } = useI18n();
  const [board, setBoard] = useState<Board>();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const show = (event: Event) => {
      if ((event as CustomEvent).detail === sessionId) setOpen(true);
    };
    const toggle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (!event.altKey || event.code !== "KeyS" || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      setOpen(value => !value);
    };
    window.addEventListener("pi:swarm-board", show);
    window.addEventListener("keydown", toggle);
    return () => {
      window.removeEventListener("pi:swarm-board", show);
      window.removeEventListener("keydown", toggle);
    };
  }, [sessionId]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    async function refresh() {
      let active = running;
      try {
        const response = await fetch(`/api/cloud/swarm/${encodeURIComponent(sessionId)}`, {
          headers: { "x-pi-cloud": "status" }, signal, cache: "no-store",
        });
        if (!response.ok) throw new Error();
        const data: Board | undefined = response.status === 204 ? undefined : await response.json();
        active ||= data?.active === true;
        if (!signal.aborted) { setBoard(data); setFailed(false); }
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        if (!signal.aborted && active) timer = window.setTimeout(refresh, open ? 1500 : 3500);
      }
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [sessionId, running, open]);

  if (!open && !board) return null;
  return <section className="cloud-swarm" aria-label={t("swarm.board")}>
    <button type="button" className="cloud-swarm-toggle" aria-keyshortcuts="Alt+S" title="Alt+S" aria-expanded={open} onClick={() => setOpen(!open)}>
      <AtelierIcon kind="cloudAgent" size={15} />
      <strong>{t("swarm.board")}</strong>
      {board?.active && <span>{t("agentSwitcher.status.running")}</span>}
      {board && <span>{t("swarm.count", { members: board.members.length, posts: board.posts.length })}</span>}
      <AtelierIcon kind={open ? "close" : "down"} size={12} />
    </button>
    {open && <div className="cloud-swarm-body">
      {failed ? <p role="alert">{t("swarm.unavailable")}</p> : !board && <p>{t("swarm.empty")}</p>}
      {board && <>
        <div className="cloud-swarm-members">
          {board.members.map(({ name, task, status, sessionId: id }) => {
            const key = board.active && status === "completed" ? "swarm.waiting" : states[status as keyof typeof states];
            return <div key={name}>
              <button type="button" disabled={!onOpenSession || !id} onClick={() => id && onOpenSession?.(id)}>
                <b>@{name}</b> · {key ? t(key) : status}
              </button> {task}
            </div>;
          })}
        </div>
        <ol>{board.posts.map(({ from, text }, index) => <li key={index}><b>@{from}</b> {text}</li>)}</ol>
      </>}
    </div>}
  </section>;
}
