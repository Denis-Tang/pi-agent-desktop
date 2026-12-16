"use client";

import { useI18n } from "@/hooks/useI18n";
import { AtelierIcon } from "./AtelierIcon";

/** Formats reported errors for a fix request: one per line, fenced so markup in them stays literal. */
export function formatPreviewErrors(errors: readonly string[]): string {
  const body = errors.join("\n");
  const longestRun = Math.max(0, ...Array.from(body.matchAll(/`+/g), (match) => match[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}\n${body}\n${fence}`;
}

/**
 * Shown under a preview whose page threw or failed to load a resource. "Ask
 * to fix" is offered only where a message can go to the conversation the
 * preview belongs to.
 */
export function HtmlPreviewErrorBar({
  errors,
  onFix,
  onDismiss,
}: {
  errors: readonly string[];
  onFix?: () => void;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  if (!errors.length) return null;
  const more = errors.length - 1;
  return (
    <div className="html-preview-error-bar" role="alert">
      <AtelierIcon kind="warning" size={14} className="html-preview-error-icon" />
      <span className="html-preview-error-text">
        <span className="html-preview-error-title">{t("preview.errorTitle")}</span>
        <span className="html-preview-error-detail" title={errors.join("\n")}>
          {errors[0]}
          {more > 0 && <span className="html-preview-error-more">{t("preview.moreErrors", { count: more })}</span>}
        </span>
      </span>
      {onFix && (
        <button type="button" className="html-preview-error-fix" onClick={onFix}>
          {t("preview.fix")}
        </button>
      )}
      <button
        type="button"
        className="html-preview-error-dismiss"
        onClick={onDismiss}
        title={t("preview.dismissError")}
        aria-label={t("preview.dismissError")}
      >
        <AtelierIcon kind="close" size={12} />
      </button>
    </div>
  );
}
