import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { history } from './history.mjs';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'worker-history-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, '.pi-worker');
  const id = randomUUID();
  const dir = join(root, 'tasks', id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'session.jsonl');
  const req = { action: 'history', id, offset: 0 };
  const read = (fields, limit) => history(root, { ...req, ...fields }, limit);
  return { home, file, read, req };
}

test('history reads exact binary chunks, including across UTF-8 boundaries, and checks only the 4096 byte tail', t => {
  const { file, read } = fixture(t);
  assert.deepEqual(read(), { header: { ok: true, size: 0, offset: 0, length: 0 }, data: Buffer.alloc(0) });
  const data = Buffer.from('abc中文\n'.repeat(1500));
  writeFileSync(file, data);
  const chunks = [];
  for (let offset = 0; ; ) {
    const proof = offset ? { tailSha256: createHash('sha256').update(data.subarray(Math.max(0, offset - 4096), offset)).digest('hex') } : {};
    const result = read({ offset, ...proof }, 809);
    const length = Math.min(809, data.length - offset);
    assert.deepEqual(result.header, { ok: true, size: data.length, offset, length });
    assert.equal(result.data.length, length);
    if (!length) break;
    chunks.push(result.data);
    offset += length;
  }
  assert.deepEqual(Buffer.concat(chunks), data);
  for (const offset of [1, data.length + 1]) {
    assert.deepEqual(read({ offset, tailSha256: '0'.repeat(64) }), { header: { ok: true, reset: true, size: data.length } });
  }
  assert.throws(() => read({ offset: 1 }));
});

test('history rejects hard links and linked parent directories', t => {
  const { file, read, home } = fixture(t);
  writeFileSync(file, 'fixture');
  linkSync(file, join(home, 'other'));
  assert.throws(() => read());
  const root = join(home, 'new');
  mkdirSync(root);
  symlinkSync(join(home, '.pi-worker', 'tasks'), join(root, 'tasks'), 'junction');
  assert.throws(() => history(root, { action: 'history', id: randomUUID(), offset: 0 }));
});

test('main returns exactly one header plus raw bytes or a static error', t => {
  const { home, file, req } = fixture(t);
  const rpc = () => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./main.mjs', import.meta.url))], {
      env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot }, input: JSON.stringify(req) });
    assert.equal(result.status, 0);
    return result.stdout;
  };
  writeFileSync(file, Buffer.from([0, 10, 255]));
  assert.deepEqual(rpc(), Buffer.concat([Buffer.from('{"ok":true,"size":3,"offset":0,"length":3}\n'), Buffer.from([0, 10, 255])]));
  linkSync(file, join(home, 'other'));
  assert.deepEqual(JSON.parse(rpc()), { error: 'Could not read Worker history.' });
});
