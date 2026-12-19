"use client";

import { useI18n } from "@/hooks/useI18n";
import { useState } from "react";
import { revealItemInDirNative } from "@/lib/desktop-native";
import { isTauriDesktop } from "@/lib/desktop-updater";

export function ChatAccessRows({ folder }: { folder?: { id: string; cwd: string } | null }) {
  const { t } = useI18n();
  const [error, setError] = useState<string | null>(null);
  const description = t(folder === null ? "chat.chatOnlyDescription" : "chat.chatFolderDescription");

  async function reveal() {
    if (!folder) return;
    setError(null);
    try {
      if (isTauriDesktop()) {
        await revealItemInDirNative(folder.cwd);
        return;
      }
      const res = await fetch("/api/chat-folder/reveal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: folder.id }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <>
      <div
        className="composer-menu-row"
        role="menuitem"
        aria-disabled="true"
        data-active="true"
        title={description}
      >
        <span style={{ flex: 1 }}>{t("chat.chatWorkspace")}</span>
        <span style={{ fontSize: "var(--fs-micro)", color: "var(--text-dim)", marginLeft: 8, whiteSpace: "normal", maxWidth: 260 }}>
          {description}
        </span>
      </div>
      {folder && (
        <button
          type="button"
          className="composer-menu-row"
          role="menuitem"
          onClick={() => void reveal()}
          title={folder.cwd}
        >
          <span style={{ flex: 1 }}>{t("chat.chatFolderReveal")}</span>
        </button>
      )}
      {error && (
        <div role="alert" style={{ padding: "4px 9px", fontSize: "var(--fs-micro)", color: "var(--danger)", whiteSpace: "normal", maxWidth: 320 }}>
          {error}
        </div>
      )}
    </>
  );
}
