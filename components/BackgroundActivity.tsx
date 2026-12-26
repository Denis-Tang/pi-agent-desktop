"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { BackgroundTaskInfo } from "@/lib/app-event-stream";
import { AtelierIcon } from "./AtelierIcon";
import { formatDuration } from "./scheduled/scheduled-helpers";

interface PopoverMetrics {
  width: number;
  right: number;
}

export function BackgroundActivity({
  tasks,
  compact = false,
}: {
  tasks: BackgroundTaskInfo[];
  compact?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [metrics, setMetrics] = useState<PopoverMetrics | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const statusText = t("chat.backgroundRunning", { count: tasks.length });
  const triggerText = compact ? String(tasks.length) : t("chat.backgroundCompact", { count: tasks.length });

  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const vw = window.innerWidth;
      const width = Math.min(320, Math.max(220, vw - 32));
      const anchorRight = triggerRef.current?.getBoundingClientRect().right ?? vw - 16;
      const left = Math.max(16, Math.min(anchorRight - width, vw - width - 16));
      setMetrics({ width, right: anchorRight - left - width });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, compact, tasks.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="background-activity">
      <button
        ref={triggerRef}
        type="button"
        className="native-toolbar-button background-activity-trigger"
        data-compact={compact || undefined}
        data-open={open || undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={statusText}
        title={statusText}
        onClick={() => setOpen((previous) => !previous)}
      >
        <span className="background-activity-dot" aria-hidden="true" />
        <span className="background-activity-trigger-label" role="status">{triggerText}</span>
        <AtelierIcon kind="down" size={11} className="background-activity-chevron" open={open} aria-hidden="true" />
      </button>
      {open && (
        <div
          className="native-popover app-menu background-activity-popover"
          role="region"
          aria-label={statusText}
          style={metrics ? { width: metrics.width, right: metrics.right } : undefined}
        >
          <div className="background-activity-header">
            <span className="background-activity-dot" aria-hidden="true" />
            <span className="background-activity-header-title">{statusText}</span>
          </div>
          <ActivityList tasks={tasks} />
        </div>
      )}
    </div>
  );
}

function ActivityList({ tasks }: { tasks: BackgroundTaskInfo[] }) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  const listRef = useRef<HTMLUListElement>(null);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [overflowTop, setOverflowTop] = useState(false);
  const [overflowBottom, setOverflowBottom] = useState(false);
  const [scrolling, setScrolling] = useState(false);
  const [thumb, setThumb] = useState<{ top: number; height: number } | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => () => {
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
  }, []);

  const syncScrollMetrics = () => {
    const el = listRef.current;
    if (!el) return;
    const { scrollTop, clientHeight, scrollHeight } = el;
    const canScroll = scrollHeight - clientHeight > 2;
    setOverflowTop(scrollTop > 2);
    setOverflowBottom(scrollTop + clientHeight < scrollHeight - 2);
    if (!canScroll) {
      setThumb(null);
      return;
    }
    const inset = 6;
    const trackHeight = Math.max(0, clientHeight - inset * 2);
    const height = Math.max(24, Math.min(trackHeight, Math.round((clientHeight / scrollHeight) * trackHeight)));
    const maxScroll = Math.max(1, scrollHeight - clientHeight);
    const top = inset + Math.round((scrollTop / maxScroll) * Math.max(0, trackHeight - height));
    setThumb({ top, height });
  };

  useLayoutEffect(() => {
    syncScrollMetrics();
    window.addEventListener("resize", syncScrollMetrics);
    return () => window.removeEventListener("resize", syncScrollMetrics);
  }, [tasks.length]);

  const handleScroll = () => {
    syncScrollMetrics();
    setScrolling(true);
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = setTimeout(() => {
      setScrolling(false);
      scrollTimerRef.current = null;
    }, 700);
  };

  return (
    <div
      className="background-activity-scroll-wrap"
      data-scrolling={scrolling || undefined}
    >
      <ul
        ref={listRef}
        className="background-activity-list"
        data-overflow-top={overflowTop || undefined}
        data-overflow-bottom={overflowBottom || undefined}
        onScroll={handleScroll}
      >
        {tasks.map(({ kind, label, startedAt }, index) => (
          <li className="background-activity-row" key={`${kind}-${startedAt}-${index}`}>
            <span className="background-activity-icon" aria-hidden="true">
              <AtelierIcon kind={kind === "agent" ? "agent" : "terminal"} size={13} />
            </span>
            <span className="background-activity-copy">
              <bdi className="background-activity-label" title={label}>{label}</bdi>
              <span className="background-activity-kind">
                {t(kind === "agent" ? "chat.backgroundAgent" : "chat.backgroundShell")}
              </span>
            </span>
            <span className="background-activity-elapsed">{formatDuration(now - startedAt)}</span>
          </li>
        ))}
      </ul>
      {thumb && (
        <span className="background-activity-scrollbar" aria-hidden="true">
          <span
            className="background-activity-scrollbar-thumb"
            style={{ height: thumb.height, transform: `translateY(${thumb.top}px)` }}
          />
        </span>
      )}
    </div>
  );
}
