import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { BackgroundTaskInfo } from "@/lib/app-event-stream";
import { formatDuration } from "./scheduled/scheduled-helpers";

export function BackgroundActivity({ tasks }: { tasks: BackgroundTaskInfo[] }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="background-activity" onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>
        <span className="background-activity-dot" aria-hidden="true" />
        <span role="status">{t("chat.backgroundRunning", { count: tasks.length })}</span>
      </summary>
      {expanded && <ActivityList tasks={tasks} />}
    </details>
  );
}

function ActivityList({ tasks }: { tasks: BackgroundTaskInfo[] }) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <ul>
      {tasks.map(({ kind, label, startedAt }, index) => (
        <li key={`${kind}-${startedAt}-${index}`}>
          <span>{t(kind === "agent" ? "chat.backgroundAgent" : "chat.backgroundShell")}</span>
          <bdi title={label}>{label}</bdi>
          <span>{formatDuration(now - startedAt)}</span>
        </li>
      ))}
    </ul>
  );
}
