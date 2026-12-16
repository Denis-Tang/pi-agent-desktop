"use client";

import { AtelierIcon } from "../AtelierIcon";
import { useI18n } from "@/hooks/useI18n";

interface Props {
  active: boolean;
  runningCount: number;
  onOpen: () => void;
}

/** The Tasks entry under New Session: opens the live overview, counts running sessions. */
export function TasksSidebarRow({ active, runningCount, onOpen }: Props) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={`sidebar-header-row sidebar-scheduled-row sidebar-tasks-row${active ? " is-active" : ""}`}
      onClick={onOpen}
      aria-current={active ? "page" : undefined}
      title={t("sidebar.tasks")}
    >
      <AtelierIcon kind="tasks" active={active} busy={runningCount > 0} />
      <span className="sidebar-scheduled-label">{t("sidebar.tasks")}</span>
      {runningCount > 0 && (
        <span className="sidebar-scheduled-badge" aria-label={t("sidebar.tasksRunning", { count: runningCount })}>
          {runningCount > 99 ? "99+" : runningCount}
        </span>
      )}
    </button>
  );
}
