import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import { createJiti } from 'jiti';

const root = mkdtempSync(join(tmpdir(), 'pi-worker-route-'));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = root;
const jiti = createJiti(import.meta.url, { alias: { '@': process.cwd() } });
const { POST } = await jiti.import('./route.ts');
const { readServers, saveServers } = await jiti.import('../../../../lib/cloud-servers.ts');
const { workerSSH, validWorkerRequest } = await jiti.import('../../../../lib/worker-ssh.ts');
const serverId = randomUUID();
const post = (fields, extra = {}) => POST(new Request('http://localhost/api/cloud/worker', {
  method: 'POST', headers: { host: 'localhost', 'x-pi-cloud': 'status', 'content-type': 'application/json', ...extra },
  body: JSON.stringify({ action: 'install', serverId, ...fields }),
}));

test('worker deployment and authorization require deliberate local JSON requests to an enabled saved server', async () => {
  for (const headers of [{ 'x-pi-cloud': '' }, { 'x-forwarded-for': '10.0.0.1' }, { origin: 'https://example.org' }]) {
    assert.equal((await post({}, headers)).status, 403);
  }
  assert.equal((await post({}, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post({ action: 'exec' })).status, 400);
  for (const action of ['deliveries', 'deliveryRead']) {
    assert.equal((await post({ action, id: randomUUID(), deliveryId: randomUUID(), path: 'a.png', offset: 0 })).status, 400);
  }
  assert.equal((await post({ action: 'authFinish', code: 'x'.repeat(524288) })).status, 413);
  assert.equal((await post({ sshHost: 'other' })).status, 404);
  await saveServers([{ id: serverId, name: 'offline', sshHost: 'test-device', enabled: false }], '0');
  assert.equal((await post({ action: 'authStart' })).status, 404);
});

test('worker accepts only fixed actions, SSH aliases and UUID lock names', async () => {
  const id = randomUUID();
  assert.ok(validWorkerRequest({ action: 'send', id }));
  for (const invalid of ['', '../task', id + ';echo', id + '\n', [id], null]) {
    assert.equal((await post({ action: 'merge', id: invalid })).status, 400);
  }
  await assert.rejects(workerSSH({ id: serverId, sshHost: '-oProxyCommand=bad', enabled: true }, { action: 'probe' }), /Invalid worker request/);
});

test('only a recognized 0.6+ version admits special starts; preflights request only the version', async t => {
  await saveServers([{ id: serverId, name: 'fixture', sshHost: 'test-device', enabled: true }], (await readServers()).revision);
  let version;
  const calls = [];
  const mock = t.mock.method(childProcess, 'execFile', (command, _args, _options, callback) => {
    assert.equal(command, 'ssh');
    const stdin = new PassThrough();
    stdin.on('finish', () => {
      const req = JSON.parse(stdin.read().toString());
      calls.push(req);
      // Old Workers ignored versionOnly and replied with the full probe fields.
      callback(null, JSON.stringify(req.action === 'probe' ? { installed: true, version } : { id: req.id }), '');
    });
    return { stdin };
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const start = (fields = {}) => post({ action: 'start', id: randomUUID(), repo: 'owner/repo', model: 'fixture/model', prompt: 'work', ...fields });
  const folder = { workspaceKind: 'folder', repo: `pi-workspace/${randomUUID()}` };
  const scratch = { workspaceKind: 'scratch', repo: `pi-scratch/${randomUUID()}`, base: '' };
  const manual = { manualBranch: true, base: 'main' };
  for (const fields of [{ ...folder, workspaceKind: undefined }, { ...scratch, workspaceKind: 'folder' },
    { ...folder, base: 'main' }, { ...manual, branch: 'topic' }, { workspaceKind: 'unknown' }]) {
    assert.equal((await start(fields)).status, 400);
    assert.deepEqual(calls.splice(0), []);
  }
  for (version of [undefined, '0.5.0', '0.6.0-rc.1', '0.6junk.0']) {
    for (const fields of [folder, scratch, manual]) {
      const res = await start(fields);
      assert.equal(res.status, 409);
      assert.equal((await res.json()).code, 'worker_outdated');
      assert.deepEqual(calls.splice(0), [{ action: 'probe', serverId, versionOnly: true }]);
    }
  }
  version = '0.6.0';
  for (const fields of [folder, scratch, manual]) {
    assert.equal((await start(fields)).status, 200);
    const [probe, submitted] = calls.splice(0);
    assert.deepEqual(probe, { action: 'probe', serverId, versionOnly: true });
    assert.equal(submitted.action, 'start');
    for (const [key, value] of Object.entries(fields)) assert.equal(submitted[key], value);
  }
  version = '0.5.0';
  assert.equal((await start()).status, 200); // Legacy default-base probe still works.
  assert.deepEqual(calls.splice(0).map(({ action, versionOnly }) => [action, versionOnly]), [['probe', true], ['start', undefined]]);
  version = '0.4.0';
  assert.equal((await start({ base: 'main' })).status, 200); // Explicit legacy base needs no probe.
  assert.deepEqual(calls.splice(0).map(({ action }) => action), ['start']);
});
