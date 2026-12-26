"use client";

import { useState } from "react";
import { AtelierIcon } from "./AtelierIcon";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";
import { stripAnsi } from "@/lib/ansi";
import {
  formatShellCommandPreview,
  formatShellDuration,
  lastNonEmptyOutputLine,
  type ShellCompletionItem,
} from "@/lib/shell-completion";

function ShellCompletionCard({ item }: { item: ShellCompletionItem }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const isError = item.status !== "completed";
  const cleanOutput = stripAnsi(item.output).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmedOutput = cleanOutput.replace(/\n+$/, "");
  const duration = formatShellDuration(item.durationMs);

  const statusBadge = item.status === "completed"
    ? t("chat.shellCompletionBadge")
    : item.status === "timed_out"
      ? (item.timeout !== undefined
        ? t("chat.shellCompletionTimedOut", { seconds: item.timeout })
        : t("chat.shellCompletionTimedOutNoSeconds"))
      : (typeof item.exitCode === "number"
        ? t("chat.shellCompletionExit", { code: item.exitCode })
        : t("chat.shellCompletionFailed"));

  const preview = item.command
    ? formatShellCommandPreview(item.command)
    : lastNonEmptyOutputLine(cleanOutput)
      || (item.error ? formatShellCommandPreview(item.error) : t("chat.shellCompletionFallbackTitle"));

  const copyPayload = trimmedOutput || item.error || item.command || "";
  const handleCopy = () => {
    if (!copyPayload) return;
    void copyText(copyPayload).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className={`shell-completion-card${isError ? " is-error" : ""}`}>
      <button
        type="button"
        className="shell-completion-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className={`shell-completion-shell${isError ? " is-error" : ""}`}>
          {item.shell}
        </span>
        <span className={`shell-completion-badge${isError ? " is-error" : ""}`}>
          {statusBadge}
        </span>
        <span className="shell-completion-preview" title={item.command || preview}>
          {preview}
        </span>
        {duration && <span className="shell-completion-duration">{duration}</span>}
        <AtelierIcon
          kind="down"
          size={12}
          className={`shell-completion-chevron${expanded ? " is-expanded" : ""}`}
        />
      </button>

      {expanded && (
        <div className="shell-completion-body">
          {item.command && (
            <pre className="shell-completion-command">
              {item.shell === "bash" ? `$ ${item.command}` : item.command}
            </pre>
          )}
          {item.error && (
            <div className="shell-completion-error">{item.error}</div>
          )}
          {trimmedOutput ? (
            <pre className="shell-completion-output">{trimmedOutput}</pre>
          ) : !item.error ? (
            <div className="shell-completion-empty">{t("chat.shellCompletionNoOutput")}</div>
          ) : null}
          {(copyPayload || item.truncated) && (
            <div className="shell-completion-footer">
              {copyPayload ? (
                <button
                  type="button"
                  className={`shell-completion-copy${copied ? " is-copied" : ""}`}
                  onClick={handleCopy}
                >
                  {copied ? t("i18n.copied") : t("i18n.copy")}
                </button>
              ) : null}
              {item.truncated && (
                <span className="shell-completion-truncated">
                  {t("chat.shellCompletionTruncated")}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ShellCompletionView({ tasks }: { tasks: ShellCompletionItem[] }) {
  return (
    <div className="shell-completion-list">
      {tasks.map((task) => (
        <ShellCompletionCard key={task.taskId} item={task} />
      ))}
    </div>
  );
}
