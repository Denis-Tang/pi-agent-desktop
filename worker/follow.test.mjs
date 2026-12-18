import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { pipeRpc } from './bridge.mjs';
import { encodeFrame } from './chat.mjs';
import { follow } from './follow.mjs';

const frame = seq => ({ seq, bytes: 3, event: { type: 'agent_start' } });
function fixture(t, state = 'completed') {
  const home = mkdtempSync(join(tmpdir(), 'worker-follow-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, '.pi-worker');
  const id = randomUUID();
  const dir = join(root, 'tasks', id);
  const runKey = randomUUID();
  const run = join(dir, 'runs', runKey);
  mkdirSync(run, { recursive: true });
  const events = join(run, 'events.jsonl');
  const progress = state => writeFileSync(join(run, 'progress.json'), JSON.stringify({ state }));
  progress(state);
  const identity = process.platform === 'linux'
    ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + ':' +
      readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1).split(' ')[19] : 'alive';
  const task = join(dir, 'task.json');
  writeFileSync(task, JSON.stringify({ id, run: { key: runKey, pid: process.pid, identity } }));
  writeFileSync(join(dir, 'session.jsonl'), '字');
  const req = { action: 'follow', id };
  async function read(fields, onFrame, options) {
    const frames = [];
    const out = new Writable({ highWaterMark: 1, write(chunk, _, done) {
      const value = JSON.parse(chunk);
      frames.push(value);
      onFrame?.(value);
      queueMicrotask(done);
    } });
    await follow(root, { ...req, ...fields }, out, { pollMs: 2, heartbeatMs: 10, maxMs: 1000, ...options });
    return frames;
  }
  return { home, root, task, req, run, events, progress, runKey, read };
}

test('matching reconnect replays afterSeq, fresh and stale keys start after the atomic snapshot', async t => {
  const { run, runKey, events, read } = fixture(t);
  const snap = { runKey, seq: 2, bytes: 1, streaming: { role: 'assistant', content: [] } };
  writeFileSync(join(run, 'streaming.json'), JSON.stringify(snap));
  const gap = { gap: true, seq: 2, bytes: 1 };
  writeFileSync(events, [frame(1), gap, frame(3)].map(encodeFrame).join(''));
  const head = { ...snap, ok: true, protocol: 1, state: 'completed' };
  const end = { end: true, state: 'completed', bytes: 3 };
  assert.deepEqual(await read({ runKey, afterSeq: 1 }), [head, gap, frame(3), end]);
  assert.deepEqual(await read(), [head, frame(3), end]);
  assert.deepEqual(await read({ runKey: randomUUID(), afterSeq: 0 }), [head, frame(3), end]);
});

test('partial line waits across heartbeat and final poll drains before end', async t => {
  const { runKey, events, progress, read } = fixture(t, 'running');
  writeFileSync(events, encodeFrame(frame(1)).trimEnd());
  const frames = await read({}, value => {
    if (value.hb) {
      appendFileSync(events, '\n' + encodeFrame(frame(2)) + '{"seq":');
      progress('stopped');
    }
  });
  assert.deepEqual(frames, [{ ok: true, protocol: 1, runKey, seq: 0, streaming: null, bytes: 3, state: 'running' },
    { hb: true }, frame(1), frame(2), { end: true, bytes: 3, state: 'stopped' }]);
});

test('large UTF-8 lines cross chunks and a new follow always binds to the newly committed run', async t => {
  const { task, runKey, events, read } = fixture(t);
  const large = frame(2);
  large.event.text = '云'.repeat(200000);
  writeFileSync(events, [frame(1), large, frame(3)].map(encodeFrame).join(''));
  const frames = await read({ runKey, afterSeq: 1 });
  assert.equal(frames[0].runKey, runKey);
  assert.deepEqual(frames.slice(1, -1), [large, frame(3)]);
  const next = randomUUID();
  const data = JSON.parse(readFileSync(task));
  data.run.key = next;
  const run = join(task, '..', 'runs', next);
  mkdirSync(run);
  writeFileSync(join(run, 'progress.json'), JSON.stringify({ state: 'completed' }));
  writeFileSync(join(run, 'events.jsonl'), encodeFrame(frame(1)));
  writeFileSync(task, JSON.stringify(data));
  const [header, event] = await read({ runKey, afterSeq: 3 });
  assert.equal(header.runKey, next);
  assert.deepEqual(event, frame(1));
});

test('dead runners fail and live follows expire without a fabricated end', async t => {
  const { task, read } = fixture(t, 'running');
  const frames = await read({}, null, { maxMs: 45 });
  assert.equal(frames[0].state, 'running');
  assert.ok(!frames.some(f => f.end));
  const data = JSON.parse(readFileSync(task));
  data.run.pid = -1;
  writeFileSync(task, JSON.stringify(data));
  const [head, end] = await read();
  assert.equal(head.state, 'failed');
  assert.equal(end.state, 'failed');
  assert.ok(end.end && end.error);
});

test('rejects invalid requests and linked logs or snapshots with a static error', async t => {
  const { read, run } = fixture(t);
  const error = { error: 'Could not follow Worker task.' };
  assert.deepEqual(await read({ afterSeq: 1 }), [error]);
  for (const name of ['streaming.json', 'events.jsonl']) {
    const path = join(run, name);
    linkSync(join(run, 'progress.json'), path);
    assert.deepEqual((await read()).at(-1), error);
    rmSync(path);
  }
});

test('EPIPE or close interrupts a blocked write without waiting for drain', { timeout: 2000 }, async t => {
  const { root, req } = fixture(t, 'running');
  for (const error of [undefined, Object.assign(new Error('pipe'), { code: 'EPIPE' })]) {
    const out = new Writable({ highWaterMark: 1, write() { queueMicrotask(() => this.destroy(error)); } });
    await follow(root, req, out);
    assert.ok(out.destroyed);
  }
});

test('deadline closes a stalled output even if the peer never drains it', async t => {
  const { root, req } = fixture(t, 'running');
  const out = new Writable({ highWaterMark: 1, write() {} });
  await follow(root, req, out, { maxMs: 30 });
  assert.ok(out.destroyed);
});

test('bridge disconnect terminates the real main follow process', { timeout: 5000 }, async t => {
  const { home, req } = fixture(t, 'running');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./main.mjs', import.meta.url))], {
    env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot }, windowsHide: true });
  t.after(() => { if (child.exitCode === null && !child.killed) child.kill(); });
  const stream = new Duplex({ read() {}, write(chunk, _, done) { this.emit('frame', JSON.parse(chunk)); done(); } });
  const exited = once(child, 'exit');
  const header = once(stream, 'frame');
  pipeRpc(stream, child);
  stream.push(JSON.stringify(req));
  stream.push(null);
  assert.equal((await header)[0].state, 'running');
  stream.destroy();
  await exited;
  assert.ok(child.killed);
});
