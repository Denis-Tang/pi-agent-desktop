import type { ScheduledTaskEvent } from "./scheduled-tasks/types";

/**
 * The one app-wide event stream of a page: running sessions, session-list versions
 * and scheduled-task events, all from `GET /api/agent/running/events`.
 *
 * A browser allows about six connections to one host over HTTP/1.1, and every open
 * EventSource holds one for good. Once they are used up, nothing else loads: a click
 * on Tasks waits for a connection that never comes free. So a new app-wide event is a
 * new frame type here, never a stream of its own (`e2e/page-open.mjs` counts them).
 *
 * The stream is open while anyone subscribes, and is replaced when the window becomes
 * visible or the network returns. The old one keeps delivering until the new one does,
 * so a run finishing just then is still announced.
 */

export interface BackgroundTaskInfo {
  kind: "shell" | "agent";
  label: string;
  startedAt: number;
}

export interface RunningFrame {
  backgroundTasks?: Record<string, BackgroundTaskInfo[]>;
  type: "running";
  runningSessionIds?: string[];
  subagentsActiveSessionIds?: string[];
  completionNotificationSuppressedSessionIds?: string[];
  sessionListVersion?: number;
  sessionUiStateRevision?: number | null;
}

export type AppFrame = RunningFrame | ScheduledTaskEvent;

export interface AppEventSubscriber {
  onFrame: (frame: AppFrame) => void;
  /** The stream (re)connected: reload whatever may have been missed meanwhile. */
  onOpen?: () => void;
}

/** Frames that carry a whole state, sent first on every connection. */
const SNAPSHOT_TYPES = new Set<string>(["running", "scheduler_owner"]);
const RETRY_MS = 1_500;
const OPEN = 1;
const CLOSED = 2;

const subscribers = new Set<AppEventSubscriber>();
/** Latest snapshots of this connection, for whoever subscribes after they arrived. */
const snapshots = new Map<string, AppFrame>();
let source: EventSource | null = null;
/** The stream being replaced, until `source` has delivered something. */
let retiring: EventSource | null = null;
/** Run events the retiring stream delivered; `source` will repeat them. */
const handedOver = new Set<string>();
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function deliver(subscriber: AppEventSubscriber, frame: AppFrame): void {
  try { subscriber.onFrame(frame); } catch { /* one consumer failing must not starve the others */ }
}

function closeSource(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  retire(null);
  source?.close();
  source = null;
  snapshots.clear();
}

function retire(stream: EventSource | null): void {
  retiring?.close();
  retiring = stream;
}

function connect(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  handedOver.clear();
  if (source?.readyState === OPEN) retire(source);
  else source?.close();
  const stream = new EventSource("/api/agent/running/events");
  source = stream;
  stream.onopen = () => {
    for (const subscriber of [...subscribers]) subscriber.onOpen?.();
  };
  stream.onmessage = (message) => {
    if (stream !== source && stream !== retiring) return;
    let frame: AppFrame;
    try { frame = JSON.parse(message.data) as AppFrame; } catch { return; /* a malformed frame */ }
    if ("runId" in frame) {
      if (stream === retiring) handedOver.add(message.data);
      else if (handedOver.delete(message.data)) return;
    }
    if (stream === source) retire(null);
    if (SNAPSHOT_TYPES.has(frame.type)) snapshots.set(frame.type, frame);
    for (const subscriber of [...subscribers]) deliver(subscriber, frame);
  };
  stream.onerror = () => {
    // EventSource retries by itself unless the browser gave up on it for good,
    // which happens after a local server restart in the desktop shell.
    if (source !== stream || stream.readyState !== CLOSED) return;
    retryTimer ??= setTimeout(connect, RETRY_MS);
  };
}

function onVisible(): void {
  if (document.visibilityState === "visible") connect();
}

export function subscribeAppEvents(subscriber: AppEventSubscriber): () => void {
  subscribers.add(subscriber);
  if (subscribers.size === 1) {
    connect();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", connect);
  } else {
    for (const frame of snapshots.values()) deliver(subscriber, frame);
  }
  return () => {
    if (!subscribers.delete(subscriber) || subscribers.size > 0) return;
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("online", connect);
    closeSource();
  };
}
