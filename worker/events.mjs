import { closeSync, lstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EVENT_LOG_MAX_BYTES, EVENT_MAX_BYTES, STREAMING_SNAPSHOT_INTERVAL_MS,
  encodeFrame, isDroppableWireEvent, slimEvent } from './chat.mjs';
import { isUuid } from './deliver.mjs';
import { writeTaskFile } from './tasks.mjs';

function removePrevious(dir, previous) {
  if (!isUuid(previous)) return;
  const run = join(dir, 'runs', previous);
  if (!lstatSync(run, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const name of ['events.jsonl', 'streaming.json']) {
    const path = join(run, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.nlink === 1) unlinkSync(path);
  }
}

export function createEventLog(dir, runKey, { previous, maxBytes = EVENT_LOG_MAX_BYTES } = {}) {
  const run = join(dir, 'runs', runKey);
  const streamingPath = join(run, 'streaming.json');
  const bytes = () => lstatSync(join(dir, 'session.jsonl'), { throwIfNoEntry: false })?.size ?? 0;
  let fd, eventLogError;
  let lastSeq = 0, size = 0, lastSnapshot = -Infinity;
  function attempt(fn) {
    try { fn(); }
    catch { eventLogError = 'Could not record Worker events.'; }
  }
  attempt(() => removePrevious(dir, previous));
  attempt(() => { fd = openSync(join(run, 'events.jsonl'), 'wx', 0o600); });

  function record(raw) {
    attempt(() => {
      const event = slimEvent(raw);
      if (!event) return;
      const seq = ++lastSeq;
      const droppable = isDroppableWireEvent(event);
      // Freeze mutable SDK objects now. Only clone the full partial when publishing a snapshot.
      const payload = size >= maxBytes && droppable ? null : JSON.stringify(event);
      const now = Date.now();
      const capture = event.type === 'message_update' && raw.message?.role === 'assistant'
        && now - lastSnapshot >= STREAMING_SNAPSHOT_INTERVAL_MS;
      const streaming = capture ? structuredClone(raw.message) : null;
      const publish = capture || event.type === 'message_end';
      if (publish) lastSnapshot = now;
      // The SDK synchronously appends after notifying us. The next event must not
      // advance this watermark, so keep the stat and ordered writes in this microtask.
      queueMicrotask(() => attempt(() => {
        const watermark = { seq, bytes: bytes() };
        if (fd !== undefined && !(size >= maxBytes && droppable)) {
          let line = `{"seq":${seq},"bytes":${watermark.bytes},"event":${payload}}\n`;
          if (Buffer.byteLength(line) > EVENT_MAX_BYTES) line = encodeFrame({ ...watermark, gap: true });
          attempt(() => {
            writeFileSync(fd, line);
            size += Buffer.byteLength(line);
          });
        }
        if (publish) writeTaskFile(streamingPath, { runKey, ...watermark, streaming });
      }));
    });
  }
  return {
    record,
    get lastSeq() { return lastSeq; },
    get eventLogError() { return eventLogError; },
    async finish() {
      await Promise.resolve(); // Drain callbacks queued by the final synchronous events.
      if (fd !== undefined) attempt(() => closeSync(fd));
      attempt(() => writeTaskFile(streamingPath, { runKey, seq: lastSeq, bytes: bytes(), streaming: null }));
    },
  };
}
