"use client";

import { Fragment, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import {
  formatGoalElapsed,
  type GoalReminderViewData,
  type GoalStatusViewData,
} from "@/lib/goal-display";
import { AtelierIcon } from "./AtelierIcon";

const CODE_MARK = "\u0000";

function markCode(command: string): string {
  return `${CODE_MARK}${command}${CODE_MARK}`;
}

function renderDelimitedCode(text: string): ReactNode[] {
  return text.split(CODE_MARK).map((segment, index) => (
    index % 2 === 1
      ? <code key={index} className="goal-inline-code">{segment}</code>
      : <Fragment key={index}>{segment}</Fragment>
  ));
}

function formatStatusTimestamp(timestamp: number | undefined, locale: string): string {
  if (!timestamp) return "";
  try {
    return new Date(timestamp).toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function GoalStatusMessageView({ data }: { data: GoalStatusViewData }) {
  const { t, locale } = useI18n();
  const time = formatStatusTimestamp(data.timestamp, locale);
  const activeElapsed = data.active
    ? (data.active.elapsedMs !== undefined
        ? formatGoalElapsed(data.active.elapsedMs)
        : data.active.elapsedText)
    : undefined;

  return (
    <div className="goal-status-wrap">
      <section className="goal-status-card" aria-label={t("chat.goalModeTitle")}>
        <div className="goal-status-header">
          <AtelierIcon kind="goal" size={14} className="goal-status-icon" aria-hidden="true" />
          <span className="goal-status-title">{t("chat.goalModeTitle")}</span>
          <span className={`goal-status-pill${data.active ? " is-active" : " is-idle"}`}>
            {t(data.active ? "chat.goalActive" : "chat.goalIdle")}
          </span>
          {activeElapsed && <span className="goal-status-meta-value">{activeElapsed}</span>}
          {data.active && data.active.continuations > 0 && (
            <span
              className="goal-status-pass"
              title={t("chat.goalPassTitle", { count: data.active.continuations })}
            >
              {t("chat.goalPassBadge", { count: data.active.continuations })}
            </span>
          )}
          {time && <span className="goal-status-time">{time}</span>}
        </div>

        <div className="goal-status-body">
          {data.active ? (
            <div className="goal-status-current">
              <div className="goal-status-objective">{data.active.objective}</div>
              <p className="goal-status-hint">
                {renderDelimitedCode(t("chat.goalActiveHint", {
                  cancel: markCode("/goal-cancel"),
                  start: markCode("/goal <objective>"),
                }))}
              </p>
            </div>
          ) : (
            <div className="goal-status-empty">
              <div className="goal-status-empty-title">{t("chat.goalNoActive")}</div>
              <p className="goal-status-hint">
                {renderDelimitedCode(t("chat.goalStartHint", {
                  command: markCode("/goal <objective>"),
                }))}
              </p>
            </div>
          )}

          {data.history.length > 0 && (
            <div className="goal-status-history">
              <div className="goal-status-section-title">{t("chat.goalEarlierHeading")}</div>
              <ul className="goal-history-list">
                {data.history.map((item, index) => {
                  const duration = item.durationMs !== undefined
                    ? formatGoalElapsed(item.durationMs)
                    : item.durationText;
                  const completed = item.status === "completed";
                  return (
                    <li key={item.id ?? `${item.status}-${index}`} className="goal-history-row">
                      <span className={`goal-history-badge${completed ? " is-completed" : " is-cancelled"}`}>
                        <AtelierIcon
                          kind={completed ? "check" : "stop"}
                          size={completed ? 10 : 9}
                          aria-hidden="true"
                        />
                        <span>{t(completed ? "chat.goalStatusCompleted" : "chat.goalStatusCancelled")}</span>
                      </span>
                      <div className="goal-history-copy">
                        <div className="goal-history-objective">{item.objective}</div>
                        {item.detail && <div className="goal-history-detail">{item.detail}</div>}
                      </div>
                      {duration && <span className="goal-history-duration">{duration}</span>}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

export function GoalReminderMessageView({ data }: { data: GoalReminderViewData }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  const heading = data.continuation !== undefined
    ? t("chat.goalReminderTitle", { count: data.continuation })
    : t("chat.goalReminderTitleNoCount");

  return (
    <div className="goal-reminder-wrap">
      <div className={`goal-reminder-card${expanded ? " is-expanded" : ""}`}>
        <button
          type="button"
          className="goal-reminder-header"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <AtelierIcon kind="repeat" size={12} className="goal-reminder-icon" aria-hidden="true" />
          <span className="goal-reminder-title">{heading}</span>
          {data.objective && (
            <span className="goal-reminder-preview" title={data.objective}>
              {data.objective}
            </span>
          )}
          {data.elapsedText && <span className="goal-reminder-elapsed">{data.elapsedText}</span>}
          <AtelierIcon
            kind="down"
            size={12}
            className={`goal-reminder-chevron${expanded ? " is-expanded" : ""}`}
            aria-hidden="true"
          />
        </button>

        {expanded && (
          <div className="goal-reminder-body">
            {data.objective && (
              <div className="goal-reminder-objective">
                <span className="goal-reminder-objective-label">{t("chat.goalObjectiveLabel")}</span>
                <span>{data.objective}</span>
              </div>
            )}
            {data.bodyText && <div className="goal-reminder-text">{data.bodyText}</div>}
          </div>
        )}
      </div>
    </div>
  );
}
