import type { TerminalEvent } from "./terminal-manager";

/**
 * One event stream for all of a page's terminals (`GET /api/terminal/events`).
 *
 * Terminal panels stay mounted behind inactive tabs, so a stream each would take one
 * of the browser's six connections per terminal and leave none for loading pages
 * (see lib/app-event-stream.ts). Opening or closing a terminal replaces the stream
 * by one that resumes every terminal from its output offset. The old one keeps
 * delivering until then, so a busy terminal cannot outrun the server's bounded
 * replay meanwhile; what both deliver is cut to the part not yet received.
 */

/** A frame of the stream: a terminal's event, or `missing` when the server no longer has it. */
export type TerminalStreamFrame = { id: string } & (TerminalEvent | { type: "missing" });

export interface TerminalStreamHandlers {
  /** Offset of the last output received; undefined before the first. */
  offset: () => number | undefined;
  onOpen: () => void;
  /** Output is always what follows `offset()`, unless `reset` says to start over. */
  onEvent: (event: TerminalEvent) => void;
  /** `fatal` when it will not reconnect by itself. */
  onError: (fatal: boolean) => void;
}

interface Entry {
  handlers: TerminalStreamHandlers;
  open: boolean;
}

const RECONNECT_MS = 1_000;
const OPEN = 1;
const CLOSED = 2;

const entries = new Map<string, Entry>();
let source: EventSource | null = null;
/** The stream being replaced, until `source` is open. */
let retiring: EventSource | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function closeSource(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  retire(null);
  source?.close();
  source = null;
}

function retire(stream: EventSource | null): void {
  retiring?.close();
  retiring = stream;
}

/** The part of an output event after `offset`; null when all of it was received before. */
function following(event: Extract<TerminalEvent, { type: "output" }>, offset: number | undefined) {
  if (offset === undefined || offset > event.offset) return event;
  const missing = event.offset - offset;
  // Output fell out of the server's history: only then does the reset stand.
  if (missing > event.data.length) return event;
  if (missing === 0) return null;
  return { type: "output" as const, data: event.data.slice(-missing), offset: event.offset };
}

/** Changes made together (several tabs restored at once) share one reopening. */
function reopenIn(ms: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(open, ms);
}

function open(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (entries.size === 0) {
    closeSource();
    return;
  }
  const params = new URLSearchParams();
  for (const [id, { handlers }] of entries) {
    const offset = handlers.offset();
    params.append("t", offset === undefined ? id : `${id}:${offset}`);
  }
  const asked = [...entries.values()];
  if (source?.readyState === OPEN) retire(source);
  else source?.close();
  const stream = new EventSource(`/api/terminal/events?${params}`);
  source = stream;
  let opened = false;
  stream.onopen = () => {
    if (source !== stream) return;
    opened = true;
    retire(null);
    // Not every entry: one added meanwhile is not on this stream yet.
    for (const entry of asked) {
      if (entry.open) continue;
      entry.open = true;
      entry.handlers.onOpen();
    }
  };
  stream.onmessage = (message) => {
    if (stream !== source && stream !== retiring) return;
    const { id, ...event } = JSON.parse(message.data) as TerminalStreamFrame;
    const entry = entries.get(id);
    if (!entry) return;
    if (event.type === "output") {
      const output = following(event, entry.handlers.offset());
      if (output) entry.handlers.onEvent(output);
      return;
    }
    // The server is done with this one; the others keep the stream.
    entries.delete(id);
    if (entries.size === 0) closeSource();
    if (event.type === "missing") entry.handlers.onError(true);
    else entry.handlers.onEvent(event);
  };
  stream.onerror = () => {
    if (stream === retiring) retire(null);
    if (source !== stream) return;
    const fatal = stream.readyState === CLOSED;
    // The browser's own retry would ask for the offsets this stream began with.
    closeSource();
    // The server ends a stream it cannot write to fast enough: resume that one at once.
    if (!fatal) reopenIn(opened ? 0 : RECONNECT_MS);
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
