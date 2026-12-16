"use client";

import { AtelierIcon } from "../AtelierIcon";
import { useI18n } from "@/hooks/useI18n";

interface Props {
  active: boolean;
  onOpen: () => void;
}

/** The Artifacts entry under New Session: opens the cross-session artifact page. */
export function ArtifactsSidebarRow({ active, onOpen }: Props) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={`sidebar-header-row sidebar-scheduled-row sidebar-artifacts-row${active ? " is-active" : ""}`}
      onClick={onOpen}
      aria-current={active ? "page" : undefined}
      title={t("sidebar.artifacts")}
    >
      <AtelierIcon kind="artifacts" active={active} />
      <span className="sidebar-scheduled-label">{t("sidebar.artifacts")}</span>
    </button>
  );
}
