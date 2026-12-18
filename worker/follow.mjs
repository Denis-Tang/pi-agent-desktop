import { once } from 'node:events';
import { closeSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CHAT_PROTOCOL_VERSION, EVENT_MAX_BYTES, FOLLOW_HEARTBEAT_MS, FOLLOW_MAX_MS, FOLLOW_POLL_MS,
  TERMINAL_STATES, encodeFrame, followFrameKind, validFollowRequest } from './chat.mjs';
import { isUuid } from './deliver.mjs';
import { openWorkerFile, readBytes } from './history.mjs';
import { snapshot } from './tasks.mjs';

function readJson(root, ...parts) {
  const file = openWorkerFile(root, ...parts);
  if (!file) return;
  try { return JSON.parse(readBytes(file.fd, 0, file.size)); }
  finally { closeSync(file.fd); }
}

// Keep raw fragments across polls. Join only at a newline, even if a UTF-8
// character straddles two chunks of a multi-megabyte event.
function* completeLines(file, cursor) {
  while (cursor.offset < file.size) {
    const data = readBytes(file.fd, cursor.offset, Math.min(256 * 1024, file.size - cursor.offset));
    cursor.offset += data.length;
    for (let start = 0; start < data.length;) {
      const end = data.indexOf(10, start);
      const part = data.subarray(start, end < 0 ? data.length : end);
      cursor.length += part.length;
      if (cursor.length >= EVENT_MAX_BYTES) throw new Error('Invalid event');
      if (end < 0) {
        cursor.parts.push(part);
        break;
      }
      const frame = JSON.parse(cursor.parts.length ? Buffer.concat([...cursor.parts, part]) : part);
      cursor.parts.length = cursor.length = 0;
      start = end + 1;
      if (!['event', 'gap'].includes(followFrameKind(frame))) throw new Error('Invalid event');
      if (frame.seq <= cursor.seq) continue;
      cursor.seq = frame.seq;
      yield frame;
    }
  }
}

export async function follow(root, req, out = process.stdout, {
  pollMs = FOLLOW_POLL_MS, heartbeatMs = FOLLOW_HEARTBEAT_MS, maxMs = FOLLOW_MAX_MS,
} = {}) {
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  const timeout = setTimeout(() => {
    stop();
    out.destroy();
  }, maxMs);
  out.once('close', stop);
  out.on('error', stop);
  let lastWrite;
  async function send(frame) {
    signal.throwIfAborted();
    if (!out.write(encodeFrame(frame))) await once(out, 'drain', { signal });
    lastWrite = Date.now();
  }
  try {
    if (out.destroyed) return;
    if (!validFollowRequest(req)) throw new Error('Invalid follow request');
    const task = readJson(root, 'tasks', req.id, 'task.json');
    const runKey = task?.run?.key;
    if (!isUuid(runKey) || task.id !== req.id) throw new Error('Unknown task');
    const dir = join(root, 'tasks', req.id);
    const run = ['tasks', req.id, 'runs', runKey];
    if (!lstatSync(join(dir, 'runs')).isDirectory()) throw new Error('Invalid runs');
    const bytes = () => {
      const file = openWorkerFile(root, 'tasks', req.id, 'session.jsonl');
      if (!file) return 0;
      closeSync(file.fd);
      return file.size;
    };
    const snap = readJson(root, ...run, 'streaming.json') ?? { seq: 0, bytes: bytes(), streaming: null, runKey };
    const header = { ok: true, protocol: CHAT_PROTOCOL_VERSION, runKey, state: snapshot(dir, task).state,
      seq: snap.seq, bytes: snap.bytes, streaming: snap.streaming };
    if (snap.runKey !== runKey || followFrameKind(header) !== 'header') throw new Error('Invalid snapshot');
    await send(header);
    const cursor = { offset: 0, parts: [], length: 0, seq: req.runKey === runKey ? req.afterSeq : header.seq };
    while (!signal.aborted) {
      // Observe completion before opening the log so the final scan includes
      // all writes preceding the runner's terminal progress update.
      const { state, error } = snapshot(dir, task);
      const file = openWorkerFile(root, ...run, 'events.jsonl');
      if (file) {
        try {
          for (const frame of completeLines(file, cursor)) await send(frame);
        } finally { closeSync(file.fd); }
      }
      if (TERMINAL_STATES.includes(state)) {
        await send({ end: true, state, bytes: bytes(), ...(error ? { error: 'Pi could not complete this turn.' } : {}) });
        return;
      }
      if (Date.now() - lastWrite >= heartbeatMs) await send({ hb: true });
      await delay(pollMs, undefined, { signal });
    }
  } catch {
    if (!signal.aborted) await send({ error: 'Could not follow Worker task.' }).catch(stop);
  } finally {
    clearTimeout(timeout);
    out.off('close', stop);
    out.off('error', stop);
  }
}
