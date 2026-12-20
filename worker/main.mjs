// One short-lived RPC per SSH channel. Long-running agents do not inherit it.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { auth } from './auth.mjs';
import { isUuid, deliveryPage, openDeliveryFile } from './deliver.mjs';
import { directory, readTaskFile, tasks } from './tasks.mjs';
import { projects } from './projects.mjs';
import { github } from './git.mjs';
import { history } from './history.mjs';
import { follow } from './follow.mjs';
import { encodeFrame } from './chat.mjs';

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

function nonGitHubTask(dir) {
  return directory(dir) && readTaskFile(join(dir, 'task.json'))?.workspaceKind !== undefined;
}

async function deliveryRead({ id, deliveryId, path, offset }) {
  let file;
  try {
    const dir = deliveryTask(id);
    if (nonGitHubTask(dir)) throw new Error('No deliveries for this workspace');
    file = await openDeliveryFile(dir, deliveryId, path, offset);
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
    case 'projects': case 'projectSet': case 'clearCache': case 'deleteProject': case 'setupLog': case 'finish':
      return projects(root, req);
    case 'deliveries': {
      const dir = deliveryTask(req.id);
      return nonGitHubTask(dir) ? { deliveries: [] } : deliveryPage(dir, req.cursor);
    }
    case 'probe': {
      const { version } = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8'));
      if (req.versionOnly === true) return { version };
      const github = spawnSync('gh', ['auth', 'status', '--hostname', 'github.com'], { stdio: 'ignore', timeout: 12000 }).status === 0;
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
  else if (req.action === 'follow') await follow(root, req);
  else if (req.action === 'history') {
    let result;
    try { result = history(root, req); }
    catch { result = { header: { error: 'Could not read Worker history.' } }; }
    process.stdout.write(encodeFrame(result.header));
    if (result.data) process.stdout.write(result.data);
  } else process.stdout.write(JSON.stringify(await handle(req)));
} catch (error) {
  // Only worker-defined, static messages may leave the host. Never print CLI
  // stderr, the request, provider failures, paths or raw exceptions.
  const safe = ['GitWorkerError', 'TaskError'].includes(error?.constructor?.name);
  process.stdout.write(JSON.stringify({ error: safe ? error.message : 'Worker operation failed.' }));
}
