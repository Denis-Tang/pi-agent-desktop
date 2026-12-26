"use client";

import { useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { formatGoalElapsed, type GoalToolViewData } from "@/lib/goal-display";
import { isToolCallExpanded, setToolCallExpanded } from "@/lib/tool-call-expansion";
import { AtelierIcon } from "./AtelierIcon";

export function GoalToolView({
  toolCallId,
  data,
  durationSeconds,
}: {
  toolCallId: string;
  data: GoalToolViewData;
  durationSeconds?: number;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(() => isToolCallExpanded(toolCallId));

  const toggleExpanded = () => {
    const next = !expanded;
    setToolCallExpanded(toolCallId, next);
    setExpanded(next);
  };

  const isComplete = data.kind === "complete";
  const title = data.status === "pending"
    ? t(isComplete ? "chat.goalCompletingTitle" : "chat.goalCancellingTitle")
    : data.status === "error"
      ? t(isComplete ? "chat.goalCompleteFailedTitle" : "chat.goalCancelFailedTitle")
      : data.status === "noop"
        ? t("chat.goalModeTitle")
        : t(isComplete ? "chat.goalCompletedTitle" : "chat.goalCancelledTitle");

  const preview = data.status === "error" || data.status === "noop"
    ? (data.errorText ?? data.summary ?? data.reason ?? "")
    : (isComplete ? (data.summary ?? "") : (data.reason ?? ""));

  const durationLabel = data.durationMs !== undefined
    ? formatGoalElapsed(data.durationMs)
    : (durationSeconds !== undefined ? `${durationSeconds}s` : undefined);

  const evidenceLabel = isComplete && data.status !== "error" && data.status !== "noop" && data.evidence.length > 0
    ? (data.evidence.length === 1
        ? t("chat.goalEvidenceOne")
        : t("chat.goalEvidenceMany", { count: data.evidence.length }))
    : undefined;

  const statusTone = data.status === "error"
    ? "is-error"
    : data.status === "completed"
      ? "is-completed"
      : data.status === "pending"
        ? "is-pending"
        : "is-cancelled";

  const iconKind = data.status === "error"
    ? "error"
    : data.status === "completed"
      ? "check"
      : data.status === "pending"
        ? "spinner"
        : data.status === "cancelled"
          ? "stop"
          : "goal";

  const iconSize = iconKind === "stop" ? 10 : 13;

  const hasBody = Boolean(
    data.errorText
    || data.objective
    || data.summary
    || data.reason
    || data.evidence.length > 0,
  );

  return (
    <div className={`goal-tool-card ${statusTone}${expanded ? " is-expanded" : ""}`}>
      <button
        type="button"
        className="goal-tool-header"
        aria-expanded={expanded}
        onClick={toggleExpanded}
      >
        <AtelierIcon kind={iconKind} size={iconSize} className={`goal-tool-icon ${statusTone}`} aria-hidden="true" />
        <span className={`goal-tool-title ${statusTone}`}>{title}</span>
        {data.status === "pending" && (
          <span className="goal-tool-badge">{t("chat.toolRunning")}</span>
        )}
        {data.status === "aborted" && (
          <span className="goal-tool-badge">{t("chat.toolCancelled")}</span>
        )}
        {data.status === "error" && (
          <span className="goal-tool-badge is-error">{t("chat.goalToolRejected")}</span>
        )}
        {preview && (
          <span className="goal-tool-preview" title={preview}>
            {preview}
          </span>
        )}
        {evidenceLabel && (
          <span className="goal-tool-pill">{evidenceLabel}</span>
        )}
        {durationLabel && (
          <span className="goal-tool-duration">{durationLabel}</span>
        )}
        <AtelierIcon
          kind="down"
          size={12}
          className={`goal-tool-chevron${expanded ? " is-expanded" : ""}`}
          aria-hidden="true"
        />
      </button>

      {expanded && hasBody && (
        <div className="goal-tool-body">
          {data.errorText && (
            <div className={`goal-tool-notice${data.status === "error" ? " is-error" : ""}`}>
              {data.errorText}
            </div>
          )}
          {data.objective && (
            <div className="goal-tool-field">
              <div className="goal-tool-field-label">{t("chat.goalObjectiveLabel")}</div>
              <div className="goal-tool-field-value">{data.objective}</div>
            </div>
          )}
          {data.summary && (
            <div className="goal-tool-summary">{data.summary}</div>
          )}
          {data.reason && (
            <div className="goal-tool-field">
              <div className="goal-tool-field-label">{t("chat.goalReasonLabel")}</div>
              <div className="goal-tool-field-value">{data.reason}</div>
            </div>
          )}
          {data.evidence.length > 0 && (
            <div className="goal-tool-evidence">
              <div className="goal-tool-field-label">{t("chat.goalEvidenceHeading")}</div>
              <ul className="goal-evidence-list">
                {data.evidence.map((item, index) => (
                  <li key={`${index}-${item}`} className="goal-evidence-item">
                    <AtelierIcon kind="check" size={11} className="goal-evidence-check" aria-hidden="true" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
