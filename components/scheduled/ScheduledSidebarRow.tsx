"use client";

import { summarizeScheduledTasks, useScheduledTasks } from "@/hooks/useScheduledTasks";
import { AtelierIcon } from "../AtelierIcon";
import { useI18n } from "@/hooks/useI18n";

interface Props {
  active: boolean;
  onOpen: () => void;
}

/** The Scheduled entry under New Session: opens the task list, badges unread runs. */
export function ScheduledSidebarRow({ active, onOpen }: Props) {
  const { t } = useI18n();
  const { tasks, runningTaskIds } = useScheduledTasks();
  const { unread, running, attention } = summarizeScheduledTasks(tasks, runningTaskIds);

  return (
    <button
      type="button"
      className={`sidebar-header-row sidebar-scheduled-row${active ? " is-active" : ""}`}
      onClick={onOpen}
      aria-current={active ? "page" : undefined}
      title={t("sidebar.scheduled")}
    >
      <AtelierIcon kind="clock" active={active} />
      <span className="sidebar-scheduled-label">{t("sidebar.scheduled")}</span>
      {running && <span className="sidebar-scheduled-dot sidebar-scheduled-dot--running" aria-hidden="true" />}
      {unread > 0 ? (
        <span className="sidebar-scheduled-badge" aria-label={t("sidebar.scheduledUnread", { count: unread })}>
          {unread > 99 ? "99+" : unread}
        </span>
      ) : attention && !running ? (
        <span className="sidebar-scheduled-dot sidebar-scheduled-dot--attention" aria-hidden="true" />
      ) : null}
    </button>
  );
}
