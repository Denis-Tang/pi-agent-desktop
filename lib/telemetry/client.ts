/**
 * The page's side of "Send error reports and usage data". Feature counts and
 * uncaught errors go to this app's own server (`/api/telemetry/client`), never
 * straight to the internet: the server scrubs and keeps them, and it is the one
 * that knows whether the switch is on.
 */

const FLUSH_DELAY_MS = 30_000;
const MAX_ERRORS_PER_PAGE = 20;

let pendingUsage: Record<string, number> = {};
let pendingErrors: Array<{ kind: string; message: string; stack?: string; where?: string }> = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
// The sidebar's existing /api/home response carries the effective opt-in.
// Until it arrives even an early pagehide or error must not queue a report.
let enabled = false;
let errorsSent = 0;
let countedOpen = false;
const seenErrors = new Set<string>();

function send(keepalive: boolean): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (enabled === false) {
    pendingUsage = {};
    pendingErrors = [];
    return;
  }
  if (Object.keys(pendingUsage).length === 0 && pendingErrors.length === 0) return;
  const body = JSON.stringify({ usage: pendingUsage, errors: pendingErrors });
  pendingUsage = {};
  pendingErrors = [];
  void fetch("/api/telemetry/client", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive,
  }).catch(() => {});
}

function schedule(): void {
  if (flushTimer || typeof window === "undefined") return;
  flushTimer = setTimeout(() => send(false), FLUSH_DELAY_MS);
}

/** Counts one use of a page feature (`page.tasks`, `settings.mcp`, …). */
export function trackUsage(name: string): void {
  if (enabled === false || typeof window === "undefined") return;
  pendingUsage[name] = (pendingUsage[name] ?? 0) + 1;
  schedule();
}

function reportError(kind: string, message: string, stack: string | undefined, where: string): void {
  if (enabled === false || errorsSent >= MAX_ERRORS_PER_PAGE) return;
  const key = `${kind}:${message}`;
  if (seenErrors.has(key)) return;
  seenErrors.add(key);
  errorsSent += 1;
  pendingErrors.push({ kind, message, stack, where });
  // An error may be followed by the page going away: send it soon.
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => send(false), 2_000);
}

function describe(value: unknown): { kind: string; message: string; stack?: string } {
  if (value instanceof Error) return { kind: value.name, message: value.message, stack: value.stack };
  return { kind: "NonError", message: typeof value === "string" ? value : "" };
}

/** Called once by components/TelemetryReporter.tsx. Returns the cleanup. */
export function installTelemetryReporter(): () => void {
  const onError = (event: ErrorEvent) => {
    // A cross-origin script or an extension: nothing to act on.
    if (!event.error && (!event.message || event.message === "Script error.")) return;
    if (typeof event.message === "string" && event.message.startsWith("ResizeObserver loop")) return;
    const { kind, message, stack } = describe(event.error ?? event.message);
    reportError(kind, message, stack, `page ${window.location.pathname}`);
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    const { kind, message, stack } = describe(event.reason);
    // Aborted fetches are how the app cancels work, not failures.
    if (kind === "AbortError") return;
    reportError(kind, message, stack, `page ${window.location.pathname}`);
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") send(true);
  };
  const onPageHide = () => send(true);

  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onPageHide);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", onPageHide);
  };
}

/** Settings switch changed on this page: stop (and drop what is queued) or resume. */
export function setTelemetryEnabledOnPage(value: boolean): void {
  enabled = value;
  if (!value) send(false);
  if (value && !countedOpen) {
    countedOpen = true;
    trackUsage("app.open");
  }
}
