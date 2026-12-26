"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { formatGoalElapsed, type ActiveGoalDisplay } from "@/lib/goal-display";
import { AtelierIcon } from "./AtelierIcon";

export interface ActiveGoalBarProps {
  goal: ActiveGoalDisplay;
  running?: boolean;
  cancelling?: boolean;
  onCancel?: () => void;
  /** Optional fixed clock for deterministic rendering in tests. */
  nowMs?: number;
}

export function ActiveGoalBar({
  goal,
  running = false,
  cancelling = false,
  onCancel,
  nowMs,
}: ActiveGoalBarProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [clockMs, setClockMs] = useState(() => nowMs ?? Date.now());

  useEffect(() => {
    if (nowMs !== undefined || goal.startedAt === undefined) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const tick = () => setClockMs(Date.now());
    const start = () => {
      if (timer !== null) return;
      tick();
      timer = setInterval(tick, 1000);
    };
    const stop = () => {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.hidden) stop();
      else start();
    };
    if (typeof document === "undefined" || !document.hidden) start();
    document?.addEventListener?.("visibilitychange", onVisibility);
    return () => {
      stop();
      document?.removeEventListener?.("visibilitychange", onVisibility);
    };
  }, [goal.startedAt, nowMs]);

  const effectiveNow = nowMs ?? clockMs;
  const elapsedLabel = goal.startedAt !== undefined
    ? formatGoalElapsed(Math.max(0, effectiveNow - goal.startedAt))
    : goal.elapsedText;
  const singleLineObjective = goal.objective.replace(/\s+/g, " ").trim();

  return (
    <div
      className={`goal-active-bar${expanded ? " is-expanded" : ""}${running ? " is-running" : ""}`}
      role="region"
      aria-label={t("chat.goalModeTitle")}
    >
      <div className="goal-active-row">
        <button
          type="button"
          className="goal-active-main"
          aria-expanded={expanded}
          title={expanded ? t("chat.goalCollapseTitle") : t("chat.goalExpandTitle")}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="goal-active-badge">
            <span className="goal-active-dot" aria-hidden="true" />
            <span>{t("chat.goalLabel")}</span>
          </span>
          <span className="goal-active-objective">{singleLineObjective}</span>
          <span className="goal-active-meta">
            {goal.waitingForHelpers && (
              <span className="goal-active-pill" title={t("chat.goalWaitingHelpersDetail")}>
                {t("chat.goalWaitingHelpers")}
              </span>
            )}
            {goal.continuations > 0 && (
              <span className="goal-active-pill" title={t("chat.goalPassTitle", { count: goal.continuations })}>
                {t("chat.goalPassBadge", { count: goal.continuations })}
              </span>
            )}
            {elapsedLabel && <span className="goal-active-elapsed">{elapsedLabel}</span>}
          </span>
          <AtelierIcon
            kind="down"
            size={12}
            className={`goal-active-chevron${expanded ? " is-expanded" : ""}`}
            aria-hidden="true"
          />
        </button>
        {onCancel && (
          <button
            type="button"
            className="goal-active-cancel"
            disabled={cancelling}
            aria-busy={cancelling || undefined}
            title={t("chat.goalCancelTitle")}
            aria-label={t("chat.goalCancelTitle")}
            onClick={onCancel}
          >
            <AtelierIcon kind="close" size={12} aria-hidden="true" />
            <span className="goal-active-cancel-label">
              {cancelling ? t("chat.goalCancelling") : t("chat.goalCancel")}
            </span>
          </button>
        )}
      </div>

      {expanded && (
        <div className="goal-active-body">
          <div className="goal-active-full-objective">{goal.objective}</div>
          {(goal.waitingForHelpers || goal.continuations > 0) && (
            <div className="goal-active-details">
              {goal.waitingForHelpers && (
                <span>{t("chat.goalWaitingHelpersDetail")}</span>
              )}
              {goal.continuations > 0 && (
                <span>{t("chat.goalPassTitle", { count: goal.continuations })}</span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
