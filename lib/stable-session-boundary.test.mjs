import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createJiti } from 'jiti';

const home = await mkdtemp(join(tmpdir(), 'pi-stable-upgrade-'));
after(() => rm(home, { recursive: true, force: true }));
process.env.PI_AGENT_HOME = home;
const profile = process.env.PI_CODING_AGENT_DIR = join(home, 'custom-profile');
const jiti = createJiti(import.meta.url, { alias: { '@': process.cwd() } });
const { listAllSessions, listSessionSummaries } = await jiti.import('./session-reader.ts');
const { startRpcSession, getRpcSessionInfos } = await jiti.import('./rpc-manager.ts');
const task = '0123456789abcdef';
const reserved = join(profile, 'cloud-workspaces', task);
async function seed(cwd) {
  const id = randomUUID();
  const dir = join(profile, 'sessions', id);
  const timestamp = '2026-12-20T00:00:00.000Z';
  const file = join(dir, `${id}.jsonl`);
  await mkdir(dir, { recursive: true });
  const data = [
    { type: 'session', version: 3, id, cwd, timestamp },
    { type: 'message', id: '12345678', parentId: null, timestamp, message: { role: 'user', content: 'old chat' } },
  ].map(entry => JSON.stringify(entry) + '\n').join('');
  await writeFile(file, data);
  return { id, file, data };
}

test('upgrade shows local history but never runs or rewrites legacy Debian sessions', async () => {
  const local = await seed(home);
  const remote = await seed(reserved);
  for (const list of [listSessionSummaries, listAllSessions]) {
    assert.deepEqual((await list()).map(s => s.id), [local.id]);
  }
  await assert.rejects(startRpcSession(remote.id, remote.file, reserved), /require Pi Agent Beta/);
  await assert.rejects(startRpcSession(randomUUID(), undefined, reserved, { cloudTask: task }), /require Pi Agent Beta/);
  for (const row of [local, remote]) assert.equal(await readFile(row.file, 'utf8'), row.data);
  assert.deepEqual(getRpcSessionInfos(), []);
});

test('old Worker deep links cannot load a transcript, send or subscribe', async () => {
  const id = `worker.${randomUUID()}.${randomUUID()}`;
  for (const [route, method] of [['sessions/[id]', 'GET'], ['agent/[id]', 'POST'], ['agent/[id]/events', 'GET']]) {
    const api = await jiti.import(`../app/api/${route}/route.ts`);
    const request = new Request('http://localhost/api/' + route.replace('[id]', id), {
      method, headers: { host: 'localhost', origin: 'http://localhost' },
    });
    const response = await api[method](request, { params: Promise.resolve({ id }) });
    assert.equal(response.status, 409, route);
    assert.equal((await response.json()).code, 'worker_session');
  }
  assert.deepEqual(getRpcSessionInfos(), []);
});

test('disabled remote route families stay private under app/api/_* and never become public routes', () => {
  for (const family of ['cloud', 'relay', 'remote-access']) {
    assert.equal(
      existsSync(new URL(`../app/api/${family}`, import.meta.url)),
      false,
      `app/api/${family} must stay disabled on Stable`,
    );
    assert.equal(
      existsSync(new URL(`../app/api/_${family}`, import.meta.url)),
      true,
      `app/api/_${family} should remain archived privately on Stable`,
    );
  }
});
