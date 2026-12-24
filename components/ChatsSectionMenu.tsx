"use client";

import type { RefObject } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { useMenuNavigation } from "@/hooks/useMenuNavigation";

interface ChatsSectionMenuProps {
  menuRef: RefObject<HTMLDivElement | null>;
  pos: { top: number; left: number };
  canCollapse: boolean;
  canExpand: boolean;
  unreadCount?: number;
  onCollapse: () => void;
  onExpand: () => void;
  onMarkAllRead?: () => void;
  onClose?: () => void;
}

/** The Chats header's "…" menu: fold or unfold the section, like Projects' collapse-all. */
export function ChatsSectionMenu({
  menuRef,
  pos,
  canCollapse,
  canExpand,
  unreadCount = 0,
  onCollapse,
  onExpand,
  onMarkAllRead,
  onClose = () => {},
}: ChatsSectionMenuProps) {
  const { t } = useI18n();
  useMenuNavigation(true, menuRef, onClose);

  return createPortal(
    <div
      ref={menuRef}
      className="project-view-menu native-popover app-menu"
      role="menu"
      aria-label={t("sidebar.chatsMenu")}
      style={{ top: pos.top, left: pos.left }}
    >
      <button type="button" role="menuitem" disabled={!canCollapse} onClick={onCollapse}>
        {t("sidebar.collapseChats")}
      </button>
      <button type="button" role="menuitem" disabled={!canExpand} onClick={onExpand}>
        {t("sidebar.expandChats")}
      </button>
      {onMarkAllRead && (
        <>
          <div className="project-view-menu-separator" role="separator" />
          <button type="button" role="menuitem" disabled={unreadCount === 0} onClick={onMarkAllRead}>
            {t("sidebar.markAllRead")}
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}
