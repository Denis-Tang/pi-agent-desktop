"use client";

import { useRef, useState } from "react";
import type { PendingComposerMessage } from "@/lib/composer-queue-types";
import { useI18n } from "@/hooks/useI18n";
import { AtelierIcon } from "./AtelierIcon";

export type ComposerQueueAction = "send" | "edit" | "delete";

export function ComposerOutbox({ items, onAction }: {
  items: PendingComposerMessage[];
  onAction?: (id: string, action: ComposerQueueAction) => Promise<void>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState<string | null>(null);
  const actionPending = useRef(false);
  const act = async (id: string, action: ComposerQueueAction) => {
    if (actionPending.current || !onAction) return;
    actionPending.current = true;
    setBusy(id);
    try { await onAction(id, action); } finally { actionPending.current = false; setBusy(null); }
  };
  if (!items.length) return null;
  return (
    <div className="composer-outbox" role="list" aria-label={t("chat.pendingMessages")}>
      {items.map(item => (
        <div className="composer-outbox-row" role="listitem" key={item.id} aria-busy={busy === item.id}>
          <AtelierIcon kind="list" size={16} className="composer-outbox-mark" aria-hidden="true" />
          <button className="composer-outbox-preview" type="button" title={item.message || t("chat.queuedImages", { count: item.images?.length ?? 0 })}
            aria-label={t("chat.editQueuedMessage") + ": " + (item.message || t("chat.queuedImages", { count: item.images?.length ?? 0 }))}
            disabled={Boolean(busy) || !onAction} onClick={() => void act(item.id, "edit")}>
            {item.message || t("chat.queuedImages", { count: item.images?.length ?? 0 })}
            {item.message && Boolean(item.images?.length) && <span className="composer-outbox-image-count"> · {t("chat.queuedImages", { count: item.images!.length })}</span>}
          </button>
          <div className="composer-outbox-actions">
            <button className="composer-outbox-send" type="button" title={t("chat.sendQueuedNowTitle")} aria-label={t("chat.sendQueuedNow")} disabled={Boolean(busy) || !onAction} onClick={() => void act(item.id, "send")}>
              <AtelierIcon kind="send" size={14} aria-hidden="true" />
              <span className="composer-outbox-send-label">{t("chat.sendQueuedNow")}</span>
            </button>
            <button type="button" title={t("chat.editQueuedMessage")} aria-label={t("chat.editQueuedMessage")} disabled={Boolean(busy) || !onAction} onClick={() => void act(item.id, "edit")}>
              <AtelierIcon kind="edit" size={14} aria-hidden="true" />
            </button>
            <button type="button" title={t("chat.deleteQueuedMessage")} aria-label={t("chat.deleteQueuedMessage")} disabled={Boolean(busy) || !onAction} onClick={() => void act(item.id, "delete")}>
              <AtelierIcon kind="trash" size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
