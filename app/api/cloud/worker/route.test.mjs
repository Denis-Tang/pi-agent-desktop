import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createJiti } from 'jiti';

const root = mkdtempSync(join(tmpdir(), 'pi-worker-route-'));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = root;
const jiti = createJiti(import.meta.url, { alias: { '@': process.cwd() } });
const { POST } = await jiti.import('./route.ts');
const { saveServers } = await jiti.import('../../../../lib/cloud-servers.ts');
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
  await assert.rejects(workerSSH('-oProxyCommand=bad', { action: 'probe' }), /Invalid worker request/);
});
