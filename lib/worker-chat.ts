// Desktop side of the P2 cloud chat (docs/agents/cloud-workspaces.md#p2-正式云聊天):
// constants and frame parsing mirrored from worker/chat.mjs (kept equal by
// lib/worker-chat.contract.test.mjs), the local layout of a Worker session, and
// the interfaces the P2 server modules implement.
//
// The one rule every P2 change keeps: a Worker session is never opened as a
// local AgentSession. Its desktop id (`worker.<serverId>.<taskId>`) is never a
// local SDK id, its mirror never lives under the SDK sessions/ directory, every
// entry point that takes a session id asks parseWorkerSessionId() first, and
// every entry point that takes a session file path refuses <AgentDir>/pi-web/cloud.
import { join } from "node:path";
import { cloudRoot, isUuid, sessionDir } from "./cloud-delivery.ts";
import type { AgentEventStreamSession } from "./agent-event-stream";
import type { AgentEventLike } from "./agent-event-wire";

export const CHAT_PROTOCOL_VERSION = 1;
export const MIN_CHAT_WORKER_VERSION = "0.3.0";
const MIB = 1024 * 1024;
export const HISTORY_MAX_BYTES = 64 * MIB;
export const HISTORY_TAIL_CHECK_BYTES = 4096;
export const FOLLOW_HEARTBEAT_MS = 15_000;
export const FOLLOW_MAX_MS = 20 * 60 * 1000;
export const MAX_SEND_IMAGES = 10;
export const MAX_SEND_IMAGE_BYTES = 10 * MIB;
export const MAX_SEND_IMAGES_TOTAL_BYTES = 20 * MIB;
export const SEND_IMAGE_TYPES = Object.freeze(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const TERMINAL_STATES = Object.freeze(["completed", "failed", "stopped"] as const);
export const TASK_STATES = Object.freeze(["starting", "running", "completed", "failed", "stopped"] as const);
export type WorkerTaskState = (typeof TASK_STATES)[number];

/** A follow stream counts as dead after this long without any frame (heartbeats included). */
export const FOLLOW_IDLE_TIMEOUT_MS = 3 * FOLLOW_HEARTBEAT_MS;
/** A worker session read waits this long for a fresh mirror before serving the cached one. */
export const HISTORY_READ_WAIT_MS = 3_000;
/** Without a viewer, a proxy closes its follow stream after this long (the server keeps running). */
export const PROXY_IDLE_CLOSE_MS = 60_000;
/** Minimum spacing of background `list` refreshes per server, driven by sidebar polls. */
export const LIST_REFRESH_MS = 5_000;

export const WORKER_SESSION_SOURCE = "worker" as const;

/** Which Worker task a desktop session id names. */
export interface WorkerSessionRef {
  serverId: string;
  taskId: string;
}

const workerIdPattern = /^worker\.([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;

/**
 * The desktop session id of a Worker task. It is not a UUID, so it can never
 * collide with a local SDK session id, and it names its server, so dispatch
 * needs no cache lookup. The SDK id inside the mirrored file is a different,
 * Worker-generated id and must never be used on the desktop.
 */
export function workerSessionId({ serverId, taskId }: WorkerSessionRef): string {
  if (!isUuid(serverId) || !isUuid(taskId)) throw new Error("Invalid worker session");
  return `worker.${serverId}.${taskId}`;
}

/** The Worker task a desktop session id names, by syntax alone (no I/O). */
export function parseWorkerSessionId(id: unknown): WorkerSessionRef | undefined {
  if (typeof id !== "string") return undefined;
  const match = workerIdPattern.exec(id);
  return match ? { serverId: match[1], taskId: match[2] } : undefined;
}

/**
 * What `GET /api/sessions` adds to a Worker session row (SessionInfo.worker). Read
 * from the local cache only; listing never waits for SSH.
 */
export interface WorkerSessionInfo extends WorkerSessionRef {
  serverName: string;
  repo: string;
  base: string;
  branch: string;
  model: string;
  state: WorkerTaskState;
  /** The cache could not be refreshed from the server recently. */
  offline: boolean;
  /** The server's Worker is older than MIN_CHAT_WORKER_VERSION: only the P1 panel works. */
  workerOutdated?: boolean;
}

// ------------------------------------------------------------ local layout
// <AgentDir>/pi-web/cloud/<serverId>/sessions/<taskId>/
//   task.json          cached summary (P1, extended by P2 with title/updatedAt/lastRunKey)
//   session.jsonl      byte mirror of the server's tasks/<taskId>/session.jsonl
//   mirror.json        { size, sha256 } of the mirrored bytes, written after each append
// <AgentDir>/pi-web/cloud/<serverId>/repos/<owner>/<repo>/
//   empty directory, the display cwd that groups a repo's sessions in the sidebar.

export function workerSessionMirrorPath(serverId: string, taskId: string): string {
  return join(sessionDir(serverId, taskId), "session.jsonl");
}

export function workerMirrorStatePath(serverId: string, taskId: string): string {
  return join(sessionDir(serverId, taskId), "mirror.json");
}

// Same grammar as worker/tasks.mjs `repoName` (plus its `.git` refusal).
const repoName = /^(?=[a-z0-9-]{1,39}\/)([a-z0-9]+(?:-[a-z0-9]+)*)\/(?!\.{1,2}$)([a-z0-9_.-]{1,100})$/i;

/** The sidebar project of a Worker session: one per server and repository. */
export function workerProjectCwd(serverId: string, repo: string): string {
  const match = repoName.exec(repo);
  if (!isUuid(serverId) || !match || /\.git$/i.test(match[2])) {
    throw new Error("Invalid worker project");
  }
  return join(cloudRoot(), serverId, "repos", match[1], match[2]);
}

/**
 * Presentation only (like isCloudWorkspaceHint): whether a cwd looks like a
 * Worker project. Authorization must use the server-side check against the real
 * agent directory, never this suffix.
 */
export function isWorkerProjectCwdHint(cwd?: string | null): boolean {
  return !!cwd && /[\\/]pi-web[\\/]cloud[\\/][a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}[\\/]repos[\\/][^\\/]+[\\/][^\\/]+[\\/]?$/i.test(cwd);
}

// ------------------------------------------------------------- validation

function base64Bytes(data: unknown): number | null {
  if (typeof data !== "string" || !data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return null;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

/** Mirror of worker validSendImages(); undefined and [] mean text only. */
export function validSendImages(images: unknown): boolean {
  if (images === undefined) return true;
  if (!Array.isArray(images) || images.length > MAX_SEND_IMAGES) return false;
  let total = 0;
  for (const image of images) {
    if (!image || typeof image !== "object" || Array.isArray(image)) return false;
    const { type, data, mimeType, ...rest } = image as Record<string, unknown>;
    if (Object.keys(rest).length || (type !== undefined && type !== "image")) return false;
    if (typeof mimeType !== "string" || !SEND_IMAGE_TYPES.includes(mimeType)) return false;
    const bytes = base64Bytes(data);
    if (bytes === null || bytes > MAX_SEND_IMAGE_BYTES) return false;
    total += bytes;
  }
  return total <= MAX_SEND_IMAGES_TOTAL_BYTES;
}

// ----------------------------------------------------------------- frames

export type HistoryHeader =
  | { ok: true; size: number; offset: number; length: number }
  | { ok: true; reset: true; size: number }
  | { error: string };

export function parseHistoryHeader(value: unknown): HistoryHeader | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.error === "string") return { error: v.error };
  if (v.ok !== true || !Number.isSafeInteger(v.size) || (v.size as number) < 0) return null;
  const size = v.size as number;
  if (v.reset === true) return { ok: true, reset: true, size };
  const { offset, length } = v;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)) return null;
  const o = offset as number, l = length as number;
  if (o < 0 || l < 0 || l > HISTORY_MAX_BYTES || o + l > size) return null;
  return { ok: true, size, offset: o, length: l };
}

/**
 * `bytes` is the size of the Worker's session.jsonl right after the SDK handled
 * that event: the visibility watermark (see worker/chat.mjs). `seq` in a header
 * is the last event the streaming snapshot already includes.
 */
export type FollowFrame =
  | { kind: "header"; runKey: string; state: WorkerTaskState; seq: number; bytes: number; streaming: Record<string, unknown> | null }
  | { kind: "event"; seq: number; bytes: number; event: AgentEventLike }
  | { kind: "gap"; seq: number; bytes: number }
  | { kind: "heartbeat" }
  | { kind: "end"; state: (typeof TERMINAL_STATES)[number]; bytes: number; error?: string }
  | { kind: "error"; error: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * Parse one NDJSON line of a follow stream. Mirrors worker followFrameKind():
 * marked frames first (a failed run's `end` carries `error`), a bare `{error}` last.
 */
export function parseFollowLine(line: string): FollowFrame | null {
  let frame: unknown;
  try { frame = JSON.parse(line); } catch { return null; }
  if (!isRecord(frame)) return null;
  if (frame.ok === true) {
    const { runKey, state, seq, bytes, streaming } = frame;
    if (frame.protocol !== CHAT_PROTOCOL_VERSION || typeof runKey !== "string" || !uuid.test(runKey)
      || !TASK_STATES.includes(state as WorkerTaskState) || !count(seq) || !count(bytes)
      || !(streaming === null || isRecord(streaming))) return null;
    return { kind: "header", runKey, state: state as WorkerTaskState, seq, bytes, streaming };
  }
  if (frame.end === true) {
    const { state, bytes, error } = frame;
    if (!TERMINAL_STATES.includes(state as never) || !count(bytes) || !(error === undefined || typeof error === "string")) return null;
    return { kind: "end", state: state as (typeof TERMINAL_STATES)[number], bytes, ...(error !== undefined ? { error: error as string } : {}) };
  }
  if (frame.hb === true) return { kind: "heartbeat" };
  if (frame.gap === true) {
    return Number.isSafeInteger(frame.seq) && (frame.seq as number) > 0 && count(frame.bytes)
      ? { kind: "gap", seq: frame.seq as number, bytes: frame.bytes } : null;
  }
  if ("seq" in frame) {
    const { seq, bytes, event } = frame;
    if (!Number.isSafeInteger(seq) || (seq as number) <= 0 || !count(bytes) || !isRecord(event) || typeof event.type !== "string") return null;
    return { kind: "event", seq: seq as number, bytes, event: event as AgentEventLike };
  }
  return typeof frame.error === "string" && Object.keys(frame).length === 1 ? { kind: "error", error: frame.error } : null;
}

/** Mirror of worker compareVersions(). */
export function compareVersions(a: string, b: string): number {
  const pa = String(a).split(".").map((part) => Number.parseInt(part, 10) || 0);
  const pb = String(b).split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

// ------------------------------------------- server modules (implemented in P2)
// Signatures the construction jobs implement; names are fixed so the jobs can
// work in parallel. See the P2 section of the design doc for behaviour.

/** lib/worker-session-registry.ts */
export interface WorkerSessionRegistry {
  /** parseWorkerSessionId() plus: the task is in the local cache of a saved server (no SSH). */
  workerSessionRef(id: string): Promise<WorkerSessionRef | undefined>;
  /** Rows for GET /api/sessions, from the local cache only; schedules a background refresh. */
  listWorkerSessions(): Promise<WorkerSessionInfo[]>;
  /** Ids of starting/running Worker sessions, for /api/agent/running and its events stream. */
  runningWorkerSessionIds(): string[];
  /** Subscribe to cache changes (a refresh changed a state, a session appeared). */
  onWorkerSessionsChanged(listener: () => void): () => void;
}

/** lib/worker-session-mirror.ts */
export interface WorkerSessionMirror {
  /**
   * Bring session.jsonl up to date with the server (history RPC, tail-hash check,
   * reset on divergence). Resolves with the mirror path; on SSH failure resolves
   * with the existing mirror and `offline: true` once `waitMs` elapsed.
   */
  syncWorkerSessionMirror(ref: WorkerSessionRef, options?: { signal?: AbortSignal; waitMs?: number }):
    Promise<{ path: string | null; offline: boolean }>;
}

/** lib/worker-session-proxy.ts: what /api/agent/[id] and its events route talk to. */
export interface WorkerSessionProxy extends AgentEventStreamSession {
  readonly ref: WorkerSessionRef;
  /**
   * Mirror bytes a page may see now: the watermark of the last event forwarded
   * to pages (header.bytes when following starts). A read of a running session
   * syncs the mirror at least this far and parses it only up to here.
   */
  visibleBytes(): number;
  /** Start following (if the run is active) and resolve after the header, or after `waitMs`. */
  ready(waitMs: number): Promise<void>;
  /** prompt (idle only, optional images) -> Worker send; abort -> Worker stop; get_state -> synthesized. */
  send(command: { type: string; [key: string]: unknown }): Promise<unknown>;
}
