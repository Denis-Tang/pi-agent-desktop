import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validSendImages } from './chat.mjs';
import { openWorkerFile, readBytes } from './history.mjs';

export const finishedMessage = 'This work has finished. Start a new session on the same branch to continue.';

const runner = fileURLToPath(new URL('./run.mjs', import.meta.url));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const repoName = /^(?=[a-z0-9-]{1,39}\/)[a-z0-9]+(?:-[a-z0-9]+)*\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i;
const modelName = /^[^/\s\p{Cc}]+\/[^\s\p{Cc}]+$/u;
export const active = (state) => state === 'starting' || state === 'running';
const starting = { state: 'starting', output: 'Preparing worker task…' };
let bootId;

function id(value, field) {
  if (typeof value !== 'string' || !uuid.test(value) || value.length !== 36) throw new TaskError(`Invalid ${field}`);
  return value;
}

export function branchName(value) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 255
    && value !== 'HEAD' && value !== '@' && !value.startsWith('-') && !value.endsWith('.')
    && !/[\p{Cc} ~^:?*\[\\]|\.\.|@\{/u.test(value)
    && value.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

export function newWorkerBranch() {
  return `pi/${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 4)}`;
}

export function workerWorkspaceKind(repo) {
  if (typeof repo !== 'string') return;
  const [owner, key, extra] = repo.split('/');
  if (extra !== undefined || key?.length !== 36 || !uuid.test(key)) return;
  return owner === 'pi-workspace' ? 'folder' : owner === 'pi-scratch' ? 'scratch' : undefined;
}

export function reservedWorkspaceRepo(repo) {
  return typeof repo === 'string' && workerWorkspaceKind(repo.toLowerCase()) !== undefined;
}

export function validWorkerWorkspaceStart({ repo, workspaceKind, manualBranch, base, branch }) {
  const empty = value => value === undefined || value === '';
  if (workspaceKind !== undefined) {
    return (workspaceKind === 'folder' || workspaceKind === 'scratch') && workspaceKind === workerWorkspaceKind(repo)
      && manualBranch === undefined && empty(base) && empty(branch);
  }
  return !reservedWorkspaceRepo(repo) && (manualBranch === undefined || manualBranch === false
    || (manualBranch === true && empty(branch)));
}

// Validate every path component before use. Folder contents never live under
// a task or GitHub project directory; scratch also has no publishable repo/.
export function taskWorkspace(root, dir, task, create = false) {
  if (task.workspaceKind === undefined) return join(dir, 'repo');
  if (workerWorkspaceKind(task.repo) !== task.workspaceKind) throw new TaskError('Invalid task workspace');
  let path = dir;
  if (task.workspaceKind === 'folder') {
    const parent = join(root, 'workspaces');
    if (!directory(parent, create)) throw new TaskError('Task workspace is missing');
    path = join(parent, task.repo.split('/')[1]);
  } else {
    path = join(dir, 'scratch');
  }
  if (!directory(path, create)) throw new TaskError('Task workspace is missing');
  return path;
}

function prompt(value = '', images) {
  if (!validSendImages(images)) throw new TaskError('Invalid images');
  if (typeof value !== 'string' || (!value.trim() && !images?.length) || Buffer.byteLength(value) > 256 * 1024) {
    throw new TaskError('Invalid prompt');
  }
  return value;
}

class TaskError extends Error {}

// Both the RPC process and the detached runner use these helpers. Each file has
// one writer at a time; readers see either the old or new complete snapshot.
export function readTaskFile(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new TaskError('Invalid task state');
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export function writeTaskFile(path, value, stagingDir = dirname(path)) {
  const temp = join(stagingDir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    // On Windows a status reader can briefly prevent replacement. Retry only
    // the rename of this complete snapshot, yielding between short bursts.
    for (let attempt = 1; ; attempt++) {
      try { return renameSync(temp, path); }
      catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 128) throw error;
        if (attempt % 16 === 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
      }
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

export function directory(path, create = false) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  try {
    if (!lstatSync(path).isDirectory()) throw new TaskError('Invalid task directory');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function identity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === 'linux') {
      bootId ??= readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // comm may contain spaces and parentheses; starttime is stat field 22.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (!['Z', 'X', 'x'].includes(fields[0]) && /^\d+$/.test(fields[19])) return `${bootId}:${fields[19]}`;
      return undefined;
    }
    // Non-Linux development fallback, used for liveness only. Never signal a
    // PID read from disk, on any platform.
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(error.code)) return undefined;
    throw error;
  }
}

function setupState(dir) {
  try {
    const { state, phase } = readTaskFile(join(dir, 'setup.json')) ?? {};
    if (['running', 'done', 'failed', 'stopped', 'interrupted', 'skipped'].includes(state)
      && (phase === undefined || phase === 'repo' || phase === 'project')) {
      return phase ? { state, phase } : { state };
    }
  } catch { /* A malformed optional setup snapshot must not hide the task. */ }
}

export function markFinished(dir, task) {
  delete task.finishing;
  task.finished = true;
  writeTaskFile(join(dir, 'task.json'), task);
}

function currentWorkBranch(dir) {
  try {
    const head = openWorkerFile(dir, 'repo', '.git', 'HEAD');
    if (!head) return null;
    try {
      if (head.size > 272) return null;
      const match = /^ref: refs\/heads\/(.+)\r?\n$/.exec(readBytes(head.fd, 0, head.size).toString('utf8'));
      return branchName(match?.[1]) ? match[1] : null;
    } finally { closeSync(head.fd); }
  } catch { return null; }
}

export function snapshot(dir, task, includeCurrentBranch = false) {
  const { id, repo, base = 'main', branch, model, run } = task;
  if (task.workspaceKind === undefined && task.finishing && !lstatSync(join(dir, 'repo'), { throwIfNoEntry: false })) markFinished(dir, task);
  const setup = task.workspaceKind === undefined ? setupState(dir) : undefined;
  const runDir = join(dir, 'runs', run.key);
  directory(runDir);
  let progress = readTaskFile(join(runDir, 'progress.json')) ?? starting;
  if (active(progress.state)) {
    const stop = readTaskFile(join(runDir, 'stop.json'));
    if (!run.identity || identity(run.pid) !== run.identity) {
      // The child could have published its final state between reading progress
      // and observing it exit. Never discard that result.
      const latest = readTaskFile(join(runDir, 'progress.json')) ?? progress;
      progress = !active(latest.state) ? latest : stop ? { state: 'stopped', output: 'Stopped.' }
        : { state: 'failed', output: latest.output, error: 'The worker process was interrupted. Send a new message to continue if the checkout is ready.' };
    } else if (stop) {
      progress = { state: progress.state, output: 'Stopping…' };
    }
  }
  return { id, repo, base, branch: task.finished && branchName(task.finishedBranch) ? task.finishedBranch : branch,
    model, runKey: run.key, state: progress.state, output: progress.output,
    ...(task.finished ? { finished: true } : {}), ...(setup ? { setup } : {}),
    ...(task.workspaceKind === undefined ? {} : { workspaceKind: task.workspaceKind }),
    ...(task.manualBranch === true ? { manualBranch: true,
      ...(includeCurrentBranch && !task.finished ? { currentBranch: currentWorkBranch(dir) } : {}) } : {}),
    ...(progress.error ? { error: progress.error } : {}) };
}

function firstTitle(dir, task) {
  try {
    const runs = join(dir, 'runs');
    // Pre-0.3 tasks identify their first request only by its initial flag.
    for (const key of task.firstRunKey ? [task.firstRunKey] : readdirSync(runs)) {
      if (!uuid.test(key) || !directory(join(runs, key))) continue;
      const request = readTaskFile(join(runs, key, 'request.json'));
      if (request?.initial || task.firstRunKey) {
        return request?.prompt.replace(/\r\n?|\n/g, ' ').match(/^.{0,200}/su)[0] || undefined;
      }
    }
  } catch { /* A missing title must not hide a task. */ }
}

export function taskUpdatedAt(dir, task, session = lstatSync(join(dir, 'session.jsonl'), { throwIfNoEntry: false })) {
  const runKey = task.run.key;
  const progress = lstatSync(join(dir, 'runs', runKey, 'progress.json'), { throwIfNoEntry: false });
  const updated = Math.max(session?.mtimeMs ?? 0, progress?.mtimeMs ?? 0)
    || lstatSync(join(dir, 'task.json')).mtimeMs;
  return new Date(updated).toISOString();
}

export function textTail(text, limit) {
  const bytes = Buffer.from(text);
  let start = Math.max(0, bytes.length - limit);
  while ((bytes[start] & 0xc0) === 0x80) start++;
  return bytes.toString('utf8', start);
}

function listItem(dir, task) {
  const item = snapshot(dir, task);
  const runKey = task.run.key;
  const session = lstatSync(join(dir, 'session.jsonl'), { throwIfNoEntry: false });
  const title = firstTitle(dir, task);
  return { ...item, output: textTail(item.output ?? '', 1024), ...(title ? { title } : {}),
    updatedAt: taskUpdatedAt(dir, task, session), runKey, sessionBytes: session?.size ?? 0 };
}

const inboxEntry = /^(\d{8})-(steer|followUp)-([a-f0-9-]{36})\.json$/;
const maxInboxBytes = 32 * 1024 * 1024; // Allows a maximum-sized image prompt while bounding the whole inbox.
const maxInboxRequests = 32;

export function runInbox(dir) {
  if (!lstatSync(dir).isDirectory()) throw new TaskError('Invalid task directory');
  return readdirSync(dir).sort().flatMap(name => {
    const match = inboxEntry.exec(name);
    return match ? [{ path: join(dir, name), seq: Number(match[1]), behavior: match[2], requestId: match[3] }] : [];
  });
}

function inboxEntries(dir) {
  try { return runInbox(dir); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function hasReceipt(runDir, requestId) {
  // Check the open name again in case the runner found a late entry and
  // reopened the mailbox while the RPC was looking at the closed name.
  return ['inbox', 'closed-inbox', 'inbox'].some(name => inboxEntries(join(runDir, name)).some(entry => entry.requestId === requestId));
}

function enqueue(runDir, req, requestId, current) {
  const inbox = join(runDir, 'inbox');
  const closed = () => new TaskError('Worker run is closed');
  if (!active(current.state) || readTaskFile(join(runDir, 'stop.json')) || !directory(inbox)) throw closed();
  let entries;
  try { entries = runInbox(inbox); }
  catch (error) { if (error.code === 'ENOENT') throw closed(); throw error; }
  if (entries.some(entry => entry.requestId === requestId)) return current;
  let count = 0, bytes = 0;
  for (const entry of entries) {
    const size = lstatSync(entry.path, { throwIfNoEntry: false })?.size ?? 0;
    if (size <= '{"status":"consumed"}'.length) continue;
    count++;
    bytes += size;
  }
  const payload = { status: 'pending', prompt: prompt(req.prompt, req.images), images: req.images };
  if (count >= maxInboxRequests || bytes + Buffer.byteLength(JSON.stringify(payload)) > maxInboxBytes) {
    throw new TaskError('Worker message queue is full');
  }
  const seq = String((entries.at(-1)?.seq ?? 0) + 1).padStart(8, '0');
  try {
    // The atomic rename is both admission and the retry receipt. There is no
    // second write that may fail after accepting a request. Closing the inbox
    // renames the directory, so a new send cannot land after its final check.
    writeTaskFile(join(inbox, `${seq}-${req.streamingBehavior}-${requestId}.json`), payload, runDir);
  } catch (error) {
    if (error.code === 'ENOENT') throw closed();
    throw error;
  }
  return current;
}

function launch(root, dir, task, text, images, requestId) {
  const key = randomUUID();
  const runs = join(dir, 'runs');
  directory(runs, true);
  const runDir = join(runs, key);
  mkdirSync(runDir, { mode: 0o700 });
  writeTaskFile(join(runDir, 'request.json'), { prompt: text, images, initial: requestId === undefined, previous: task.run?.key });

  const child = spawn(process.execPath, [runner, root, task.id, key], {
    detached: true, stdio: 'ignore', windowsHide: true, cwd: root,
    env: { ...process.env, NODE_OPTIONS: '', DO_NOT_TRACK: '1' },
  });
  child.on('error', () => {}); // A failed spawn has no process identity and is recorded below.
  child.unref();
  const run = { key, pid: child.pid, identity: identity(child.pid) };
  if (!run.identity) {
    writeTaskFile(join(runDir, 'request.json'), { prompt: text });
    writeTaskFile(join(runDir, 'progress.json'), {
      state: 'failed', output: 'Worker task did not start.', error: 'Could not start the worker process.', lastSeq: 0,
    });
  }
  const next = { ...task, run, ...(requestId ? {} : { firstRunKey: key }),
    requests: requestId ? [...task.requests, requestId] : task.requests };
  // This is the commit point. The child will not touch the workspace before it
  // can see this exact run key. If the RPC dies before this write, a retry can
  // safely launch a new child; after it, retries observe the committed run.
  writeTaskFile(join(dir, 'task.json'), next);
  return snapshot(dir, next);
}

// The RPC caller serializes task mutations (including Git RPCs) by task id
// using flock. The runner never writes task.json and needs no RPC lock.
export async function tasks(root, req) {
  try {
    if (typeof root !== 'string' || !isAbsolute(root)) throw new TaskError('Invalid worker root');
    root = resolve(root);
    if (!req || !['start', 'status', 'send', 'stop', 'list'].includes(req.action)) {
      throw new TaskError('Invalid task action');
    }
    const store = join(root, 'tasks');
    if (req.action === 'list') {
      if (!directory(root) || !directory(store)) return { tasks: [] };
      const results = [];
      for (const entry of readdirSync(store, { withFileTypes: true })) {
        if (!entry.isDirectory() || !uuid.test(entry.name) || entry.name.length !== 36) continue;
        const dir = join(store, entry.name);
        const task = readTaskFile(join(dir, 'task.json'));
        if (task) results.push(listItem(dir, task));
      }
      return { tasks: results };
    }

    const taskId = id(req.id, 'task ID');
    if (req.action === 'start') mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!directory(root) || !directory(store, req.action === 'start')) throw new TaskError('Unknown task');
    const dir = join(store, taskId);
    if (req.action === 'start') {
      const { repo, model, workspaceKind, manualBranch } = req;
      let { base = '' } = req;
      if (typeof repo !== 'string' || !repoName.test(repo) || /\.git$/i.test(repo) || /\s/.test(repo)
        || !validWorkerWorkspaceStart(req)) throw new TaskError('Invalid repository or workspace');
      const selected = workspaceKind !== undefined || manualBranch === true ? undefined
        : req.branch === undefined || req.branch === '' ? newWorkerBranch() : req.branch;
      if ((base !== '' && !branchName(base)) || (selected !== undefined && !branchName(selected))) throw new TaskError('Invalid branch');
      if (typeof model !== 'string' || model.length > 256 || !modelName.test(model) || /\s/.test(model)) {
        throw new TaskError('Invalid model');
      }
      const text = prompt(req.prompt, req.images);
      directory(dir, true);
      const existing = readTaskFile(join(dir, 'task.json'));
      if (existing) {
        if (existing.workspaceKind !== workspaceKind || !!existing.manualBranch !== (manualBranch === true)
          || (workspaceKind !== undefined && existing.repo !== repo)) throw new TaskError('Task workspace does not match');
        return snapshot(dir, existing);
      }
      if (workspaceKind !== undefined) {
        return launch(root, dir, { id: taskId, repo, base: 'workspace', branch: 'workspace', model, workspaceKind,
          requests: [] }, text, req.images);
      }
      if (!base) {
        const { defaultBranch } = await import('./git.mjs');
        try { base = await defaultBranch(repo); }
        catch { throw new TaskError('Could not resolve the GitHub default branch. Check access or specify a base branch.'); }
      }
      if (selected && (selected.toLowerCase() === base.toLowerCase() || selected.toLowerCase() === 'main')) {
        throw new TaskError('Choose a separate working branch.');
      }
      const { launchInProject } = await import('./projects.mjs');
      return await launchInProject(root, repo, taskId, () =>
        launch(root, dir, { id: taskId, repo, base, branch: selected ?? base, model, requests: [],
          ...(manualBranch === true ? { manualBranch: true } : {}) }, text, req.images));
    }

    const task = directory(dir) && readTaskFile(join(dir, 'task.json'));
    if (!task) throw new TaskError('Unknown task');
    const current = snapshot(dir, task, req.action === 'status');
    if (req.action === 'status') return current;
    if (req.action === 'stop') {
      if (!active(current.state)) return current;
      const runDir = join(dir, 'runs', task.run.key);
      writeTaskFile(join(runDir, 'stop.json'), true);
      return snapshot(dir, task);
    }

    if (current.finished) throw new TaskError(finishedMessage);
    const requestId = id(req.requestId, 'request ID');
    const behavior = req.streamingBehavior;
    if (behavior !== undefined && behavior !== 'steer' && behavior !== 'followUp') throw new TaskError('Invalid streaming behavior');
    if (req.expectedRunKey !== undefined && id(req.expectedRunKey, 'expected run key') !== task.run.key) {
      throw new TaskError('Worker run has changed');
    }
    const runs = join(dir, 'runs');
    const runDir = join(runs, task.run.key);
    if (task.requests.includes(requestId) || hasReceipt(runDir, requestId)) return current;
    if (req.expectedRunKey === undefined && readdirSync(runs).some(key => key !== task.run.key && uuid.test(key)
      && directory(join(runs, key)) && hasReceipt(join(runs, key), requestId))) {
      throw new TaskError('Worker run has changed');
    }
    if (behavior !== undefined) return enqueue(runDir, req, requestId, current);
    const text = prompt(req.prompt, req.images);
    if (active(current.state)) throw new TaskError('Task is still active');
    if (!readTaskFile(join(dir, 'checkout.json')) || !directory(taskWorkspace(root, dir, task))) {
      throw new TaskError('Task checkout is not ready');
    }
    return launch(root, dir, task, text, req.images, requestId);
  } catch (error) {
    if (error instanceof TaskError) throw error;
    throw new TaskError('Could not access worker task storage');
  }
}
