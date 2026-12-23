import type { TerminalEvent } from "./terminal-manager";

/**
 * One event stream for all of a page's terminals (`GET /api/terminal/events`).
 *
 * Terminal panels stay mounted behind inactive tabs, so a stream each would take one
 * of the browser's six connections per terminal and leave none for loading pages
 * (see lib/app-event-stream.ts). Opening or closing a terminal reopens the stream
 * with every terminal's output offset, so no output is lost or repeated.
 */

/** A frame of the stream: a terminal's event, or `missing` when the server no longer has it. */
export type TerminalStreamFrame = { id: string } & (TerminalEvent | { type: "missing" });

export interface TerminalStreamHandlers {
  /** Offset of the last output received; undefined before the first. */
  offset: () => number | undefined;
  onOpen: () => void;
  onEvent: (event: TerminalEvent) => void;
  /** `fatal` when it will not reconnect by itself. */
  onError: (fatal: boolean) => void;
}

interface Entry {
  handlers: TerminalStreamHandlers;
  open: boolean;
}

const RECONNECT_MS = 1_000;
const CLOSED = 2;

const entries = new Map<string, Entry>();
let source: EventSource | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function closeSource(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  source?.close();
  source = null;
}

/** Changes made together (several tabs restored at once) share one reopening. */
function reopenIn(ms: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(open, ms);
}

function open(): void {
  closeSource();
  if (entries.size === 0) return;
  const params = new URLSearchParams();
  for (const [id, { handlers }] of entries) {
    const offset = handlers.offset();
    params.append("t", offset === undefined ? id : `${id}:${offset}`);
  }
  const stream = new EventSource(`/api/terminal/events?${params}`);
  source = stream;
  stream.onopen = () => {
    for (const entry of [...entries.values()]) {
      if (entry.open) continue;
      entry.open = true;
      entry.handlers.onOpen();
    }
  };
  stream.onmessage = (message) => {
    const { id, ...event } = JSON.parse(message.data) as TerminalStreamFrame;
    const entry = entries.get(id);
    if (!entry) return;
    if (event.type === "output") {
      entry.handlers.onEvent(event);
      return;
    }
    // The server is done with this one; the others keep the stream.
    entries.delete(id);
    if (entries.size === 0) closeSource();
    if (event.type === "missing") entry.handlers.onError(true);
    else entry.handlers.onEvent(event);
  };
  stream.onerror = () => {
    if (source !== stream) return;
    const fatal = stream.readyState === CLOSED;
    // The browser's own retry would ask for the offsets this stream began with.
    closeSource();
    if (!fatal) reopenIn(RECONNECT_MS);
    for (const entry of [...entries.values()]) {
      entry.open = false;
      entry.handlers.onError(fatal);
    }
  };
}

/** Receive a terminal's events; the returned function stops. */
export function openTerminalStream(id: string, handlers: TerminalStreamHandlers): () => void {
  const entry: Entry = { handlers, open: false };
  entries.set(id, entry);
  reopenIn(0);
  return () => {
    if (entries.get(id) !== entry) return;
    entries.delete(id);
    // Closing at once matters on pagehide, where no timer runs any more.
    if (entries.size === 0) closeSource();
    else reopenIn(0);
  };
}
