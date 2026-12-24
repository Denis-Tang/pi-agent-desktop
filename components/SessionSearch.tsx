"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { formatRelativeTime } from "@/lib/i18n/format";
import type { SessionInfo } from "@/lib/types";
import type { SessionSearchResponse } from "@/lib/session-search";
import { isLocalSession } from "./local-session-catalog";

import { AtelierIcon } from "./AtelierIcon";
import { isImeComposing } from "@/lib/ime";

export function SessionSearch({ open, query, children, selectedSessionId, onSelectSession, archivedSessionIds, unreadSessionIds, onReturnToSearch }: {
  open: boolean;
  query: string;
  children: ReactNode;
  selectedSessionId: string | null;
  onSelectSession: (session: SessionInfo, entryId?: string, blockIndex?: number) => void;
  /** Ids of every session in an archived family: their results are tagged, not hidden. */
  archivedSessionIds?: ReadonlySet<string>;
  /** Ids of currently unread sessions so results reflect unread status too. */
  unreadSessionIds?: ReadonlySet<string>;
  /** Called when pressing ArrowUp on the first result or Escape to return focus to the search input. */
  onReturnToSearch?: () => void;
}) {
  const { t, locale } = useI18n();
  const [state, setState] = useState<{ query: string; response?: SessionSearchResponse; failed?: boolean }>({ query: "" });
  const search = query.trim();
  const response = state.query === search ? state.response : undefined;
  const failed = state.query === search && state.failed;

  // Re-runs only when the query changes. It deliberately does not depend on the
  // session-list version: ordinary agent activity bumps that version every few
  // seconds, which used to refetch (and re-order) results while they were being
  // read.
  useEffect(() => {
    if (!open || !search) return;
    const controller = new AbortController();
    setState({ query: search });
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/sessions/search?${new URLSearchParams({ q: search })}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as SessionSearchResponse;
        if (!controller.signal.aborted) {
          setState({ query: search, response: { ...data, results: data.results.filter(({ session }) => isLocalSession(session)) } });
        }
      } catch {
        if (!controller.signal.aborted) setState({ query: search, failed: true });
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, search]);

  const handleResultKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (isImeComposing(event)) return;
    const list = event.currentTarget.closest<HTMLElement>("[data-session-search-results]");
    if (!list) return;
    const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>("button[data-session-search-result]"));
    const index = buttons.indexOf(event.currentTarget);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      buttons[Math.min(buttons.length - 1, index + 1)]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (index <= 0) onReturnToSearch?.();
      else buttons[index - 1]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      buttons[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      buttons[buttons.length - 1]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      onReturnToSearch?.();
    }
  };

  return !open || !search ? children : (
    <div className="min-h-20 flex-1 overflow-y-auto" data-session-search-results aria-busy={!response && !failed}>
      <div role="status" className="px-3 py-2 text-xs text-text-muted">
        {failed ? t("sidebar.sessionSearchFailed") : !response ? t("sidebar.sessionSearching")
          : response.results.length === 0 ? t("sidebar.sessionSearchEmpty")
          : t("sidebar.sessionSearchCount", { count: response.results.length })}
      </div>
      {response?.truncated && (
        <div role="status" className="px-3 pb-2 text-xs text-text-muted">{t("sidebar.sessionSearchPartial")}</div>
      )}
      {response?.results.map(({ session, entryId, blockIndex, before, match, after }) => {
        const isUnread = unreadSessionIds?.has(session.id) === true;
        return (
          <button
            key={session.id}
            type="button"
            data-session-search-result
            onClick={() => onSelectSession(session, entryId, blockIndex)}
            onKeyDown={handleResultKeyDown}
            aria-current={session.id === selectedSessionId ? "true" : undefined}
            className={`block w-full cursor-pointer border-b border-border px-3 py-2 text-left hover:bg-bg-hover focus-visible:outline-2 focus-visible:outline-accent ${session.id === selectedSessionId ? "bg-bg-selected" : ""}`}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              {isUnread && (
                <AtelierIcon kind="unread" size={12} className="session-search-unread-icon" aria-label={t("sidebar.newSessionActivity")} />
              )}
              <span className={`min-w-0 truncate text-xs ${isUnread ? "font-semibold" : "font-medium"} text-text`}>{session.name || session.firstMessage}</span>
              {archivedSessionIds?.has(session.id) && (
                <span className="shrink-0 rounded-[4px] border border-border px-1 text-[10px] leading-[14px] text-text-dim">{t("sidebar.archived")}</span>
              )}
            </span>
            <span className="mt-1 flex min-w-0 gap-2 text-[10px] text-text-dim">
              <span
                className="min-w-0 flex-1 truncate"
                title={session.workspaceKind === "chat" ? t("sidebar.chats") : session.cwd}
              >
                {session.workspaceKind === "chat" ? t("sidebar.chats") : session.cwd}
              </span>
              <span className="shrink-0">{formatRelativeTime(session.modified, locale)}</span>
            </span>
            <span className="mt-1 block text-xs leading-relaxed wrap-anywhere text-text-muted">
              {before}<mark className="rounded-sm bg-accent/20 text-text">{match}</mark>{after}
            </span>
          </button>
        );
      })}
    </div>
  );
}
