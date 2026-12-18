// One short-lived RPC per SSH channel. Long-running agents do not inherit it.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { auth } from './auth.mjs';
import { isUuid, listDeliveries, openDeliveryFile } from './deliver.mjs';
import { tasks } from './tasks.mjs';
import { github } from './git.mjs';

process.umask(0o077);
const root = join(homedir(), '.pi-worker');
process.env.PATH = `${root}/bin:${process.env.PATH}`;
process.env.GH_NO_UPDATE_NOTIFIER = '1';
process.env.GH_PROMPT_DISABLED = '1';

// Immutable snapshots need neither a live task nor its mutation lock.
function deliveryTask(id) {
  if (!isUuid(id)) throw new Error('Invalid task ID.');
  return join(root, 'tasks', id);
}

async function deliveryRead({ id, deliveryId, path, offset }) {
  let file;
  try {
    file = await openDeliveryFile(deliveryTask(id), deliveryId, path, offset);
  } catch {
    process.stdout.write('{"error":"Could not read delivery file."}\n');
    return;
  }
  const { size, sha256, stream } = file;
  process.stdout.write(JSON.stringify({ ok: true, size, sha256 }) + '\n');
  // Never append JSON to a partial binary frame. The client can resume it.
  try { await pipeline(stream, process.stdout); }
  catch { process.exitCode = 1; }
}

async function handle(req) {
  switch (req.action) {
    case 'deliveries': return { deliveries: await listDeliveries(deliveryTask(req.id)) };
    case 'probe': {
      const github = spawnSync('gh', ['auth', 'status', '--hostname', 'github.com'], { stdio: 'ignore', timeout: 12000 }).status === 0;
      const { version } = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8'));
      return { installed: true, version, github, ...await auth(root, { action: 'authStatus' }) };
    }
    case 'authStart': case 'authFinish': case 'authStatus':
      try { return await auth(root, req); }
      catch { return { error: 'Worker authorization failed or expired. Start sign-in again.' }; }
    case 'diff': case 'prStatus': case 'pr': case 'merge': {
      const task = await tasks(root, { action: 'status', id: req.id });
      if (['starting', 'running'].includes(task.state)) return { error: 'Wait for the agent to stop first.' };
      return github(join(root, 'tasks', task.id, 'repo'), req, task);
    }
    case 'start': case 'send': case 'list': case 'status': case 'stop':
      return tasks(root, req);
    default: return { error: 'Invalid worker operation' };
  }
}

try {
  const req = JSON.parse(readFileSync(0, 'utf8'));
  if (req.action === 'deliveryRead') await deliveryRead(req);
  else process.stdout.write(JSON.stringify(await handle(req)));
} catch (error) {
  // Only worker-defined, static messages may leave the host. Never print CLI
  // stderr, the request, provider failures, paths or raw exceptions.
  const safe = ['GitWorkerError', 'TaskError'].includes(error?.constructor?.name);
  process.stdout.write(JSON.stringify({ error: safe ? error.message : 'Worker operation failed.' }));
}
