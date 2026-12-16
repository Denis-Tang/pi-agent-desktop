"use client";

import { APP_REPOSITORY_URL, PRODUCT_NAME } from "@/lib/branding";
import { handleExternalLinkClick } from "@/lib/desktop-native";
import { resolveStarPrompt } from "@/lib/star-prompt";
import { useI18n } from "@/hooks/useI18n";
import { AtelierIcon } from "./AtelierIcon";

/**
 * One-time "star us on GitHub" card. AppShell decides when to show it
 * (lib/star-prompt.ts); any answer, including the close button, retires it.
 */
export function StarPrompt({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();

  const dismiss = () => {
    resolveStarPrompt("dismissed");
    onClose();
  };

  return (
    <aside className="native-star-prompt" aria-label={t("starPrompt.title", { product: PRODUCT_NAME })} aria-live="polite">
      <button
        type="button"
        className="native-star-prompt-close"
        aria-label={t("starPrompt.close")}
        title={t("starPrompt.close")}
        onClick={dismiss}
      >
        <AtelierIcon kind="close" size={12} />
      </button>
      <div className="native-star-prompt-title">
        <AtelierIcon kind="star" size={18} className="native-star-prompt-icon" />
        {t("starPrompt.title", { product: PRODUCT_NAME })}
      </div>
      <div className="native-star-prompt-body">{t("starPrompt.body")}</div>
      <div className="native-star-prompt-actions">
        <button type="button" className="native-button" onClick={dismiss}>
          {t("starPrompt.dismiss")}
        </button>
        <a
          className="native-button native-button-primary"
          href={APP_REPOSITORY_URL}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => {
            resolveStarPrompt("starred");
            handleExternalLinkClick(event, APP_REPOSITORY_URL);
            onClose();
          }}
        >
          {t("starPrompt.star")}
        </a>
      </div>
    </aside>
  );
}
