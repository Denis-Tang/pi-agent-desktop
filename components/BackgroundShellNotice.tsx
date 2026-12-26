"use client";

import { useI18n } from "@/hooks/useI18n";
import { formatShellCommandPreview, type ActiveBackgroundShell } from "@/lib/shell-completion";

export function BackgroundShellNotice({
  tasks,
  showStop,
  onStop,
}: {
  tasks: readonly ActiveBackgroundShell[];
  showStop: boolean;
  onStop?: () => void;
}) {
  const { t } = useI18n();
  if (tasks.length === 0) return null;

  const first = tasks[0];
  const label = tasks.length === 1
    ? t("chat.backgroundShellRunningOne", {
      shell: first.shell,
      command: formatShellCommandPreview(first.command, 90),
    })
    : t("chat.backgroundShellRunningMany", {
      count: tasks.length,
      command: formatShellCommandPreview(first.command, 70),
    });

  return (
    <div className="background-shell-notice" role="status" aria-live="polite">
      <span className="background-shell-dot" aria-hidden="true" />
      <span className="background-shell-text" title={tasks.map((item) => `${item.shell}: ${item.command}`).join("\n")}>
        {label}
      </span>
      {showStop && onStop && (
        <button
          type="button"
          className="background-shell-stop"
          onClick={onStop}
        >
          {t("chat.backgroundShellStop")}
        </button>
      )}
    </div>
  );
}
