// P2 cloud chat protocol: the source of truth for how a Worker session reaches
// the desktop chat view. lib/worker-chat.ts mirrors these rules and
// lib/worker-chat.contract.test.mjs keeps both sides equal.
//
// Design: docs/agents/cloud-workspaces.md#p2-正式云聊天. In short:
// - history: the desktop mirrors tasks/<id>/session.jsonl byte for byte
//   (append-only, verified by the hash of the bytes just before the offset);
// - follow: one long-lived RPC streams the current run's events as NDJSON
//   frames, numbered per run, resumable after a drop;
// - events are stored and sent in the desktop's client wire form
//   (lib/agent-event-wire.ts toClientAgentEvent), produced here by slimEvent();
// - every event frame carries `bytes`, the size of session.jsonl right after the
//   SDK handled that event. The SDK emits message_end before it appends the
//   message, with no await in between, so the runner takes the size in a
//   queueMicrotask callback: after this event's synchronous append and before
//   the next event (a setImmediate could run after later events). The desktop shows only the mirrored bytes up
//   to the watermark of the events it has forwarded: a page never sees a
//   message in the file before its event, the same order as a local session.

export const CHAT_PROTOCOL_VERSION = 1;
/** The first Worker version that serves history/follow and image prompts. */
export const MIN_CHAT_WORKER_VERSION = '0.3.0';

/** Bytes per `history` reply: one SSH call normally carries the whole delta; the desktop loops past this. */
export const HISTORY_MAX_BYTES = 64 * 1024 * 1024;
/** The desktop proves its mirror matches by hashing this many bytes before its offset. */
export const HISTORY_TAIL_CHECK_BYTES = 4096;

/** A follow stream writes `{hb:true}` at least this often, so a dead link is noticed. */
export const FOLLOW_HEARTBEAT_MS = 15_000;
/** A follow stream ends itself after this long; the desktop reconnects with afterSeq. */
export const FOLLOW_MAX_MS = 20 * 60 * 1000;
/** How often a follow stream polls events.jsonl and progress.json for new data. */
export const FOLLOW_POLL_MS = 100;

/** events.jsonl stops recording droppable events (deltas, tool updates) past this size. */
export const EVENT_LOG_MAX_BYTES = 64 * 1024 * 1024;
/** One recorded event line may not exceed this; larger events are replaced by a gap marker. */
export const EVENT_MAX_BYTES = 8 * 1024 * 1024;
/** streaming.json (the in-progress assistant message) is rewritten at most this often. */
export const STREAMING_SNAPSHOT_INTERVAL_MS = 150;

/** Image prompts: equal to the desktop's MAX_ATTACHED_IMAGES / MAX_ATTACHED_IMAGE_BYTES. */
export const MAX_SEND_IMAGES = 10;
export const MAX_SEND_IMAGE_BYTES = 10 * 1024 * 1024;
/** Decoded bytes of all images of one prompt together (SSH stdin, phone memory). */
export const MAX_SEND_IMAGES_TOTAL_BYTES = 20 * 1024 * 1024;
export const SEND_IMAGE_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha256 = /^[a-f0-9]{64}$/;

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------- requests

/** `{action:'history', id, offset, tailSha256?}`: tailSha256 is required when offset > 0. */
export function validHistoryRequest(req) {
  if (!isObject(req) || req.action !== 'history' || typeof req.id !== 'string' || !uuid.test(req.id)) return false;
  if (!Number.isSafeInteger(req.offset) || req.offset < 0) return false;
  if (req.offset === 0) return req.tailSha256 === undefined;
  return typeof req.tailSha256 === 'string' && sha256.test(req.tailSha256);
}

/**
 * `{action:'follow', id, runKey?, afterSeq?}`. Without runKey the stream follows
 * the task's current run from its end (only new events). With runKey it replays
 * that run's events after afterSeq (0 = from the start) and then follows it.
 */
export function validFollowRequest(req) {
  if (!isObject(req) || req.action !== 'follow' || typeof req.id !== 'string' || !uuid.test(req.id)) return false;
  if (req.runKey === undefined) return req.afterSeq === undefined;
  return typeof req.runKey === 'string' && uuid.test(req.runKey)
    && Number.isSafeInteger(req.afterSeq) && req.afterSeq >= 0;
}

function base64Bytes(data) {
  if (typeof data !== 'string' || !data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return null;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

/** Images of a `send` (or `start`) request. Undefined and [] both mean "text only". */
export function validSendImages(images) {
  if (images === undefined) return true;
  if (!Array.isArray(images) || images.length > MAX_SEND_IMAGES) return false;
  let total = 0;
  for (const image of images) {
    // The page sends pi's ImageContent ({type:'image', data, mimeType}); `type` is optional here.
    if (!isObject(image) || Object.keys(image).some((key) => !['type', 'data', 'mimeType'].includes(key))) return false;
    if (image.type !== undefined && image.type !== 'image') return false;
    if (!SEND_IMAGE_TYPES.includes(image.mimeType)) return false;
    const bytes = base64Bytes(image.data);
    if (bytes === null || bytes > MAX_SEND_IMAGE_BYTES) return false;
    total += bytes;
  }
  return total <= MAX_SEND_IMAGES_TOTAL_BYTES;
}

// ------------------------------------------------------------------ frames
// `history` reply: first line JSON header, then exactly `length` raw bytes.
//   {ok:true, size, offset, length}            bytes [offset, offset+length) of session.jsonl
//   {ok:true, reset:true, size}                 the mirror diverged: refetch from offset 0
//   {error:"..."}                               static, safe message
// `follow` reply: NDJSON, one frame per line.
//   {ok:true, protocol, runKey, state, seq, bytes, streaming}
//                     header: streaming.json, written atomically as one consistent
//                     snapshot {runKey, seq, bytes, streaming} (streaming: the
//                     in-progress assistant message or null). Events follow from seq+1.
//   {seq, bytes, event}                         one client-wire event
//   {gap:true, seq, bytes}                      event `seq` was not recorded (too large / log full)
//   {hb:true}                                   heartbeat
//   {end:true, state, bytes, error?}            terminal state (after every event was sent); closes
//   {error:"..."}                               static, safe message; stream closes

export const FOLLOW_FRAME_KINDS = Object.freeze(['header', 'event', 'gap', 'heartbeat', 'end', 'error']);
export const TERMINAL_STATES = Object.freeze(['completed', 'failed', 'stopped']);
export const TASK_STATES = Object.freeze(['starting', 'running', 'completed', 'failed', 'stopped']);

export function encodeFrame(frame) {
  return `${JSON.stringify(frame)}\n`;
}

const count = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * Classify one parsed follow line. Returns null for anything malformed. A
 * terminal frame may carry `error` (a failed run), so frames with a marker
 * (ok/end/hb/gap/seq) are classified first; a bare `{error}` is a stream error.
 */
export function followFrameKind(frame) {
  if (!isObject(frame)) return null;
  if (frame.ok === true) {
    return frame.protocol === CHAT_PROTOCOL_VERSION && typeof frame.runKey === 'string' && uuid.test(frame.runKey)
      && TASK_STATES.includes(frame.state) && count(frame.seq) && count(frame.bytes)
      && (frame.streaming === null || isObject(frame.streaming)) ? 'header' : null;
  }
  if (frame.end === true) {
    return TERMINAL_STATES.includes(frame.state) && count(frame.bytes)
      && (frame.error === undefined || typeof frame.error === 'string') ? 'end' : null;
  }
  if (frame.hb === true) return 'heartbeat';
  if (frame.gap === true) return Number.isSafeInteger(frame.seq) && frame.seq > 0 && count(frame.bytes) ? 'gap' : null;
  if ('seq' in frame) {
    return Number.isSafeInteger(frame.seq) && frame.seq > 0 && count(frame.bytes)
      && isObject(frame.event) && typeof frame.event.type === 'string' ? 'event' : null;
  }
  return typeof frame.error === 'string' && Object.keys(frame).length === 1 ? 'error' : null;
}

// ------------------------------------------------------------------ events
// Reduce an SDK AgentSessionEvent to what the desktop's toClientAgentEvent()
// would produce, without the desktop-only projections (signatures, tool
// details), which the desktop re-applies idempotently. Contract:
//   toClientAgentEvent(slimEvent(e)) deepEquals toClientAgentEvent(e)
//   slimEvent(e) === null  <=>  toClientAgentEvent(e) === null
// The Worker needs this because only the raw event still has `partial`, from
// which a tool call delta gets its id and tool name.

const OMITTED = new Set(['turn_start', 'turn_end', 'entry_appended']);

function toolCallMetadata(update) {
  if ((update.type !== 'toolcall_start' && update.type !== 'toolcall_delta') || !isObject(update.partial)) return null;
  const { content } = update.partial;
  if (!Array.isArray(content) || typeof update.contentIndex !== 'number') return null;
  const block = content[update.contentIndex];
  if (!isObject(block) || block.type !== 'toolCall') return null;
  const id = typeof block.id === 'string' ? block.id : typeof block.toolCallId === 'string' ? block.toolCallId : null;
  const toolName = typeof block.name === 'string' ? block.name : typeof block.toolName === 'string' ? block.toolName : null;
  return id !== null && toolName !== null ? { id, toolName } : null;
}

const nested = (event) => typeof event.parentToolCallId === 'string' && event.parentToolCallId !== '';

export function slimEvent(event) {
  if (!isObject(event) || typeof event.type !== 'string' || OMITTED.has(event.type)) return null;
  const { type } = event;
  if ((type === 'message_start' || type === 'message_end') && isObject(event.message) && event.message.role === 'system') return null;
  if (type === 'message_start' && isObject(event.message) && event.message.role !== 'assistant') {
    return { type, message: { role: event.message.role } };
  }
  if (type === 'message_update') {
    const update = event.assistantMessageEvent;
    if (!isObject(update)) return null;
    if (!('partial' in update)) return { type, assistantMessageEvent: update };
    const metadata = toolCallMetadata(update);
    const { partial: _partial, ...delta } = update;
    void _partial;
    return { type, assistantMessageEvent: metadata ? { ...delta, ...metadata } : delta };
  }
  if (type === 'tool_execution_start') {
    return nested(event) ? { type, toolCallId: event.toolCallId, toolName: event.toolName, parentToolCallId: event.parentToolCallId } : event;
  }
  if (type === 'tool_execution_update') {
    return nested(event) ? null : { type, toolCallId: event.toolCallId, toolName: event.toolName, partialResult: event.partialResult };
  }
  if (type === 'tool_execution_end') {
    return { type, toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError,
      ...(nested(event) ? { parentToolCallId: event.parentToolCallId } : {}) };
  }
  if (type === 'agent_end') return { type };
  return event;
}

/** Events a later event repairs: never worth a gap marker, skipped once the log is full. */
export function isDroppableWireEvent(event) {
  if (event.type === 'tool_execution_update') return true;
  if (event.type !== 'message_update') return false;
  const update = event.assistantMessageEvent;
  return isObject(update) && typeof update.type === 'string' && update.type.endsWith('_delta');
}

/** Compare dotted versions ("0.3.0"). Returns <0, 0, >0. Non-numeric parts count as 0. */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map((part) => Number.parseInt(part, 10) || 0);
  const pb = String(b).split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}
