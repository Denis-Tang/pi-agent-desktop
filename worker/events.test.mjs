import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createAgentSession, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { createEventLog } from './events.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'worker-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = randomUUID();
  const run = join(dir, 'runs', key);
  mkdirSync(run, { recursive: true });
  const file = join(dir, 'session.jsonl');
  const events = join(run, 'events.jsonl');
  const frames = () => readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse);
  const snapshot = () => JSON.parse(readFileSync(join(run, 'streaming.json')));
  return { dir, key, run, file, events, frames, snapshot };
}

test('real SDK persists each faux user, assistant and tool message in its message_end microtask window', async t => {
  const { dir, key, file, frames } = fixture(t);
  const faux = fauxProvider({ models: [{ id: 'local' }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, modelRuntime, model: faux.getModel('local'),
    sessionManager: SessionManager.open(file, dir, dir), tools: ['ls'], settingsManager: SettingsManager.inMemory() });
  t.after(() => session.dispose());
  faux.setResponses([() => fauxAssistantMessage([fauxToolCall('ls', { path: '.' })], { stopReason: 'toolUse' }),
    () => fauxAssistantMessage('finished')]);
  const log = createEventLog(dir, key);
  session.subscribe(log.record);
  await session.prompt('列出目录');
  await log.finish();
  const rows = frames();
  const data = readFileSync(file);
  let offset = 0;
  const roles = [];
  for (const line of data.toString().trimEnd().split('\n')) {
    const start = offset;
    offset += Buffer.byteLength(line) + 1;
    const entry = JSON.parse(line);
    if (entry.type !== 'message' || entry.message.role === 'system') continue;
    const index = rows.findIndex(row => row.event.type === 'message_end' && row.bytes === offset);
    assert.ok(index > 0, entry.message.role);
    assert.deepEqual(rows[index].event.message, entry.message);
    assert.ok(rows[index - 1].bytes <= start);
    roles.push(entry.message.role);
  }
  assert.deepEqual(roles, ['user', 'assistant', 'toolResult', 'assistant']);
  assert.equal(rows.filter(r => r.event.type === 'message_end').length, roles.length);
});

const delta = text => ({ type: 'message_update', message: { role: 'assistant', text },
  assistantMessageEvent: { type: 'text_delta', delta: text } });

test('filtered events, throttled immutable snapshots and unconditional clears use the same watermark', async t => {
  const { dir, key, file, frames, snapshot } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const log = createEventLog(dir, key);
  log.record({ type: 'turn_start' });
  const first = delta('a');
  log.record(first);
  first.message.text = 'mutated';
  await Promise.resolve();
  const expected = { runKey: key, seq: 1, bytes: 0, streaming: delta('a').message };
  assert.deepEqual(snapshot(), expected);
  log.record(delta('b'));
  await Promise.resolve();
  assert.deepEqual(snapshot(), expected);
  t.mock.timers.tick(150);
  log.record(delta('c'));
  writeFileSync(file, '字');
  await Promise.resolve();
  assert.deepEqual(snapshot(), { ...expected, seq: 3, bytes: 3, streaming: delta('c').message });
  log.record({ type: 'message_end', message: { role: 'assistant' } });
  await Promise.resolve();
  assert.deepEqual(snapshot(), { runKey: key, seq: 4, bytes: 3, streaming: null });
  log.record({ type: 'agent_end' });
  await log.finish();
  assert.deepEqual(snapshot(), { runKey: key, seq: 5, bytes: 3, streaming: null });
  assert.deepEqual(frames().map(r => r.seq), [1, 2, 3, 4, 5]);
  assert.equal(log.lastSeq, 5);
});

test('oversize gaps and full logs preserve non-droppable frames', async t => {
  const { dir, key, frames } = fixture(t);
  const log = createEventLog(dir, key, { maxBytes: 1 });
  log.record({ type: 'custom', text: 'a'.repeat(8 * 1024 * 1024) });
  log.record(delta('d'));
  log.record({ type: 'tool_execution_update' });
  log.record({ type: 'agent_end' });
  await log.finish();
  assert.deepEqual(frames(), [{ seq: 1, bytes: 0, gap: true }, { seq: 4, bytes: 0, event: { type: 'agent_end' } }]);
});

test('storage failures are nonfatal and previous cleanup leaves hard links and unrelated files alone', async t => {
  const { dir, key, events, run } = fixture(t);
  const previous = randomUUID();
  const old = join(dir, 'runs', previous);
  mkdirSync(old);
  for (const name of ['streaming.json', 'events.jsonl', 'request.json']) writeFileSync(join(old, name), '');
  mkdirSync(events);
  const log = createEventLog(dir, key, { previous });
  log.record({ type: 'agent_start' });
  await log.finish();
  assert.equal(log.eventLogError, 'Could not record Worker events.');
  assert.deepEqual(['streaming.json', 'events.jsonl', 'request.json'].map(n => existsSync(join(old, n))), [false, false, true]);
  linkSync(join(old, 'request.json'), join(old, 'events.jsonl'));
  rmSync(events, { recursive: true });
  const next = createEventLog(dir, key, { previous });
  await next.finish();
  assert.ok(existsSync(join(old, 'events.jsonl')));
  assert.ok(existsSync(join(run, 'streaming.json')));
});
