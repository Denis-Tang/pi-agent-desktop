import { isTauriDesktop } from "@/lib/desktop-updater";

/**
 * Windows keeps one clipboard owner at a time: `OpenClipboard` fails outright
 * while another process (a clipboard manager, a terminal, an RDP session)
 * holds it, and it is released milliseconds later. The Tauri plugin surfaces
 * that as a rejected `writeText`, so a few short retries turn a failed copy
 * into a successful one.
 */
export const TAURI_CLIPBOARD_RETRY_DELAYS_MS = [25, 60];

export interface ClipboardDeps {
  /** Whether the Tauri clipboard plugin should be tried first. */
  desktop: boolean;
  /** `writeText` from `@tauri-apps/plugin-clipboard-manager`. */
  writeDesktop?: (text: string) => Promise<void>;
  /** `navigator.clipboard.writeText`, when the browser exposes it. */
  writeNavigator?: (text: string) => Promise<void>;
  /** The `execCommand("copy")` fallback with a temporary textarea. */
  writeExecCommand: (text: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Ticket of the newest `copyText` call. A copy that is still retrying when the
 * user asks for another one must not land afterwards: the clipboard holds a
 * single value, so a stale write silently replaces what the user just copied.
 */
let latestCopyTicket = 0;

/**
 * The OS clipboard has one writer. A slow desktop write that started before a
 * newer copy must settle before that copy's write reaches the OS, otherwise
 * the older value can land last. Every real write attempt joins this FIFO
 * chain; retry sleeps stay outside it, so a waiting retry never stalls a newer
 * copy behind it.
 */
let writeQueue: Promise<unknown> = Promise.resolve();

function enqueueWrite<T>(write: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(write);
  // A rejected write must not break the chain for every later copy.
  writeQueue = run.catch(() => {});
  return run;
}

/** A newer `copyText` call took over before this one could write: nothing landed. */
export class SupersededCopyError extends Error {
  constructor(message = "A newer copy request superseded this one") {
    super(message);
    this.name = "SupersededCopyError";
  }
}

async function writeDesktopWithRetry(
  text: string,
  writeDesktop: (text: string) => Promise<void>,
  sleep: (ms: number) => Promise<void>,
  isSuperseded: () => boolean,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= TAURI_CLIPBOARD_RETRY_DELAYS_MS.length; attempt += 1) {
    const ensureCurrent = () => {
      if (isSuperseded()) throw new SupersededCopyError();
    };
    try {
      await enqueueWrite(async () => {
        ensureCurrent();
        try {
          await writeDesktop(text);
        } finally {
          // A newer copy may have been requested while this write ran, and it
          // wins even when the write itself failed.
          ensureCurrent();
        }
      });
      return;
    } catch (error) {
      if (error instanceof SupersededCopyError || isSuperseded()) throw new SupersededCopyError();
      lastError = error;
    }
    const delay = TAURI_CLIPBOARD_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) break;
    // Deliberately outside the write queue: a sleeping retry must not hold the
    // clipboard a newer copy is waiting to reach.
    await sleep(delay);
    // A newer copy was requested while this one waited out the retry delay.
    if (isSuperseded()) throw new SupersededCopyError();
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Copies through a temporary textarea. The focused element and the current
 * selection are saved and restored, so a fallback copy never scrolls the
 * transcript back, drops a text selection or moves the caret.
 */
export async function copyWithExecCommand(text: string): Promise<void> {
  const activeElement = typeof document.activeElement === "object" ? document.activeElement as HTMLElement | null : null;
  const selection = typeof document.getSelection === "function" ? document.getSelection() : null;
  const savedRanges: Range[] = [];
  if (selection) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      savedRanges.push(selection.getRangeAt(index).cloneRange());
    }
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "0";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";

  try {
    document.body.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const copied = typeof document.execCommand === "function" && document.execCommand("copy");
    if (!copied) throw new Error("Copy failed");
  } finally {
    textarea.remove();
    if (activeElement && typeof activeElement.focus === "function") {
      activeElement.focus({ preventScroll: true });
    }
    if (selection) {
      selection.removeAllRanges();
      for (const range of savedRanges) selection.addRange(range);
    }
  }
}

function defaultDeps(): ClipboardDeps {
  const desktop = isTauriDesktop();
  return {
    desktop,
    writeDesktop: desktop
      // Platform-specific module: it exists only in the desktop bundle, so a
      // static import would be pulled into every browser build.
      ? async (text) => {
          const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
          await writeText(text);
        }
      : undefined,
    writeNavigator: typeof navigator !== "undefined" && navigator.clipboard?.writeText
      ? (text) => navigator.clipboard.writeText(text)
      : undefined,
    writeExecCommand: copyWithExecCommand,
    sleep: (ms) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    },
  };
}

/**
 * Copies text to the system clipboard: the Tauri plugin (with transient-failure
 * retries) on desktop, `navigator.clipboard` in the browser, and a textarea +
 * `execCommand("copy")` last. Every path is overridable for tests.
 */
export async function copyText(text: string, overrides: Partial<ClipboardDeps> = {}): Promise<void> {
  const deps: ClipboardDeps = { ...defaultDeps(), ...overrides };
  const ticket = ++latestCopyTicket;
  const isSuperseded = () => ticket !== latestCopyTicket;
  const ensureCurrent = () => {
    if (isSuperseded()) throw new SupersededCopyError();
  };
  /** One write attempt: checked before and after, so a newer copy wins either way. */
  const write = (attempt: (text: string) => Promise<void>) => enqueueWrite(async () => {
    ensureCurrent();
    try {
      await attempt(text);
    } finally {
      // The newer copy wins even when this attempt failed.
      ensureCurrent();
    }
  });

  if (deps.desktop && deps.writeDesktop) {
    try {
      ensureCurrent();
      await writeDesktopWithRetry(text, deps.writeDesktop, deps.sleep, isSuperseded);
      ensureCurrent();
      return;
    } catch (error) {
      // A superseded copy never falls back: the newer one owns the clipboard.
      if (error instanceof SupersededCopyError) throw error;
      ensureCurrent();
      // The plugin never became available; browser APIs are the next best try.
    }
  }

  // A slower, older copy must never replace what a newer one already wrote.
  ensureCurrent();

  if (deps.writeNavigator) {
    try {
      await write(deps.writeNavigator);
      ensureCurrent();
      return;
    } catch (error) {
      if (error instanceof SupersededCopyError) throw error;
      ensureCurrent();
      // Clipboard permission denied or a document that is not focused yet.
    }
  }

  ensureCurrent();
  try {
    await write(deps.writeExecCommand);
  } finally {
    // A copy requested while this write settled still supersedes it, and must
    // never surface as this copy's own failure.
    ensureCurrent();
  }
}
