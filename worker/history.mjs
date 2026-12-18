import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { HISTORY_MAX_BYTES, HISTORY_TAIL_CHECK_BYTES, validHistoryRequest } from './chat.mjs';

// Only fixed names and validated UUIDs reach this walk. Pin the checked file for
// the entire read, including its size. The session and event log may grow.
export function openWorkerFile(root, ...parts) {
  let path = root;
  for (const part of parts) {
    const parent = lstatSync(path, { throwIfNoEntry: false });
    if (!parent) return;
    if (!parent.isDirectory()) throw new Error('Invalid Worker directory');
    path = join(path, part);
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== join(realpathSync(root), ...parts)) {
    throw new Error('Invalid Worker file');
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== stat.dev || actual.ino !== stat.ino) {
      throw new Error('Worker file changed');
    }
    return { fd, size: actual.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function readBytes(fd, offset, length) {
  const data = Buffer.allocUnsafe(length);
  for (let pos = 0; pos < length;) {
    const count = readSync(fd, data, pos, length - pos, offset + pos);
    if (!count) throw new Error('Incomplete Worker file');
    pos += count;
  }
  return data;
}

export function history(root, req, limit = HISTORY_MAX_BYTES) {
  if (!validHistoryRequest(req)) throw new Error('Invalid history request');
  const file = openWorkerFile(root, 'tasks', req.id, 'session.jsonl');
  if (!file) return { header: { ok: true, size: 0, offset: 0, length: 0 }, data: Buffer.alloc(0) };
  const { fd, size } = file;
  const { offset } = req;
  try {
    if (offset) {
      const start = Math.max(0, offset - HISTORY_TAIL_CHECK_BYTES);
      if (offset > size || createHash('sha256').update(readBytes(fd, start, offset - start)).digest('hex') !== req.tailSha256) {
        return { header: { ok: true, reset: true, size } };
      }
    }
    const length = Math.min(limit, size - offset);
    return { header: { ok: true, size, offset, length }, data: readBytes(fd, offset, length) };
  } finally {
    closeSync(fd);
  }
}
