import { execFile, spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { openWorkerFile, readBytes } from './history.mjs';
import { active, directory, markFinished, readTaskFile, reservedWorkspaceRepo, snapshot, taskUpdatedAt, textTail, writeTaskFile } from './tasks.mjs';
import {
  MAX_PROJECT_CHECKOUTS, MAX_SETUP_SCRIPT_BYTES, PROJECT_SCHEMA_VERSION, REPO_ENVIRONMENT_FILE, SETUP_LOG_TAIL_BYTES,
  projectDir, projectKey, projectLockPath, repoInstallCommand, validClearCacheRequest,
  validDeleteProjectRequest, validFinishRequest, validProjectSetRequest, validProjectsRequest, validSetupScript,
} from './project.mjs';

const busy = { error: 'Project is busy. Try again when all sessions are idle.' };
const invalid = { error: 'Invalid project request.' };
const validId = id => validFinishRequest({ action: 'finish', id });

function projectPath(root, repo, create = false) {
  const { owner } = projectKey(repo);
  const dir = projectDir(root, repo);
  return directory(join(root, 'projects'), create) && directory(join(root, 'projects', owner), create)
    && directory(dir, create) ? dir : undefined;
}

// flock(1) on an inherited descriptor locks the open file description. The
// parent keeps it until close, even after flock exits. No helper left running.
function lock(path, { shared = false, waitSeconds = 0 } = {}) {
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid lock file.');
    const wait = waitSeconds ? ['-w', String(waitSeconds)] : ['-n'];
    const result = spawnSync('flock', [shared ? '-s' : '-x', ...wait, '3'], {
      // Let flock report contention itself before the process watchdog fires.
      stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000 + waitSeconds * 1000, windowsHide: true,
    });
    if (result.status === 0) return fd;
    if (result.status !== 1) throw new Error('Could not lock project.');
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  closeSync(fd);
}

function projectLock(root, repo, shared = false) {
  const { owner } = projectKey(repo);
  directory(join(root, 'locks'), true);
  directory(join(root, 'locks', 'projects'), true);
  directory(join(root, 'locks', 'projects', owner), true);
  return lock(projectLockPath(root, repo), { shared });
}

export function taskLock(root, id, { waitSeconds = 0 } = {}) {
  if (!validId(id)) throw new Error('Invalid task ID.');
  return lock(join(root, id + '.lock'), { waitSeconds });
}

function readTask(dir, id) {
  const task = directory(dir) && readTaskFile(join(dir, 'task.json'));
  if (!task || task.id !== id || !validId(task.run?.key) || !projectKey(task.repo)) throw new Error('Invalid task.');
  directory(join(dir, 'runs'));
  return task;
}

function* sessions(root, repo) {
  const store = join(root, 'tasks');
  if (!directory(store)) return;
  for (const entry of readdirSync(store, { withFileTypes: true })) {
    if (!entry.isDirectory() || !validId(entry.name)) continue;
    const dir = join(store, entry.name);
    if (!lstatSync(join(dir, 'task.json'), { throwIfNoEntry: false })) continue;
    const task = readTask(dir, entry.name);
    if (task.workspaceKind === undefined && (!repo || task.repo.toLowerCase() === repo.toLowerCase())) yield { dir, task };
  }
}

// Called under the existing SSH task lock, or a task lock acquired below.
// Never wait for a project lock inside a task mutation.
export async function finishTask(dir, id, force = false) {
  const task = readTask(dir, id);
  if (task.workspaceKind !== undefined) return { error: 'This workspace cannot be finished.' };
  const current = snapshot(dir, task);
  if (active(current.state)) return { id, blocked: 'running' };
  if (!current.finished) {
    const work = join(dir, 'repo');
    if (!force) {
      if (!directory(work)) throw new Error('Missing checkout.');
      const { finishBlocker } = await import('./git.mjs');
      const blocked = await finishBlocker(work, task, readTaskFile(join(dir, 'checkout.json')));
      if (blocked) return { id, blocked };
    }
    if (task.manualBranch === true && !task.finishing) {
      const { publishedBranch } = await import('./git.mjs');
      // Capture the confirmed branch before removing .git. An explicit force
      // can discard even a corrupt checkout or publication record.
      task.finishedBranch = await publishedBranch(work, task).catch(error => {
        if (!force) throw error;
      });
    }
    writeTaskFile(join(dir, 'task.json'), { ...task, finishing: true });
    await rm(work, { force: true, recursive: true });
    markFinished(dir, task);
  }
  return { id, finished: true, ...(task.finishedBranch ? { branch: task.finishedBranch } : {}) };
}

async function trimCheckouts(root, repo, id) {
  const older = [...sessions(root, repo)]
    .filter(({ dir, task }) => task.id !== id && !task.finished && directory(join(dir, 'repo')))
    .map(({ dir, task }) => ({ dir, id: task.id, updated: taskUpdatedAt(dir, task) }))
    .sort((a, b) => a.updated.localeCompare(b.updated));
  let excess = older.length + 1 - MAX_PROJECT_CHECKOUTS;
  for (const item of older) {
    if (excess <= 0) break;
    const fd = taskLock(root, item.id);
    if (fd === undefined) continue;
    try {
      if ((await finishTask(item.dir, item.id)).finished) excess--;
    } catch { /* An unreadable checkout is never a safe candidate. */ }
    finally { closeSync(fd); }
  }
}

export async function launchInProject(root, repo, id, launch) {
  // start already owns the new id's lock. On the Linux Worker, try (never
  // wait for) a shared lock so deletion cannot miss the new task.json.
  const fd = process.platform === 'linux' ? projectLock(root, repo, true) : undefined;
  if (process.platform === 'linux' && fd === undefined) return busy;
  let current;
  try { current = launch(); }
  finally { if (fd !== undefined) closeSync(fd); }
  if (active(current.state)) await trimCheckouts(root, repo, id).catch(() => {});
  return current;
}

function readProject(dir, repo) {
  const data = readTaskFile(join(dir, 'project.json'));
  if (data === undefined) return;
  if (data?.schema !== PROJECT_SCHEMA_VERSION || data.repo?.toLowerCase() !== repo.toLowerCase()
    || !Number.isFinite(Date.parse(data.updatedAt)) || !Number.isFinite(Date.parse(data.createdAt))
    || (data.setup !== undefined && !validSetupScript(data.setup))) throw new Error('Invalid project.');
  return data;
}

async function changeProject(root, { action, repo, setup }) {
  const lock = projectLock(root, repo);
  if (lock === undefined) return busy;
  const held = [lock];
  try {
    const dir = projectPath(root, repo, action === 'projectSet');
    if (action === 'projectSet') {
      const old = readProject(dir, repo);
      const now = new Date().toISOString();
      writeTaskFile(join(dir, 'project.json'), { schema: PROJECT_SCHEMA_VERSION, repo: old?.repo ?? repo,
        createdAt: old?.createdAt ?? now, updatedAt: now, ...(setup === null ? {} : { setup }) });
      return { ok: true };
    }
    const idle = [];
    for (const { dir, task: { id } } of sessions(root, repo)) {
      const fd = taskLock(root, id);
      if (fd === undefined) return busy;
      held.push(fd);
      const current = snapshot(dir, readTask(dir, id));
      if (active(current.state)) return busy;
      if (!current.finished) idle.push({ dir, id });
    }
    const env = dir && join(dir, 'environment');
    const cache = env && directory(env) && join(env, 'cache');
    if (cache) directory(cache);
    if (action === 'clearCache') {
      if (cache) await rm(cache, { recursive: true, force: true });
    } else {
      for (const item of idle) await finishTask(item.dir, item.id, true);
      if (dir) await rm(dir, { recursive: true, force: true });
    }
    return { ok: true };
  } finally {
    for (const fd of held.reverse()) closeSync(fd);
  }
}

function size(paths, deadline) {
  if (!paths.length) return 0;
  const timeout = Math.floor(deadline - performance.now());
  if (timeout <= 0) return null;
  return new Promise(resolve => {
    execFile('du', ['-sk', '--', ...paths], { timeout, killSignal: 'SIGKILL', windowsHide: true }, (error, output) => {
      if (error) return resolve(null);
      const rows = output.trim().split('\n');
      const bytes = rows.reduce((sum, row) => sum + Number.parseInt(row, 10) * 1024, 0);
      resolve(rows.length === paths.length && Number.isSafeInteger(bytes) ? bytes : null);
    });
  });
}

function hasInstall(work) {
  const file = openWorkerFile(work, ...REPO_ENVIRONMENT_FILE.split('/'));
  if (!file) return false;
  try {
    if (file.size > MAX_SETUP_SCRIPT_BYTES * 4) return false;
    return !!repoInstallCommand(readBytes(file.fd, 0, file.size).toString());
  }
  finally { closeSync(file.fd); }
}

async function list(root) {
  const deadline = performance.now() + 20_000;
  const groups = new Map();
  const store = join(root, 'projects');
  if (directory(store)) {
    for (const owner of readdirSync(store, { withFileTypes: true })) {
      if (!owner.isDirectory()) continue;
      for (const entry of readdirSync(join(store, owner.name), { withFileTypes: true })) {
        const repo = owner.name + '/' + entry.name;
        if (entry.isDirectory() && projectKey(repo) && !reservedWorkspaceRepo(repo)) groups.set(repo.toLowerCase(), []);
      }
    }
  }
  for (const { dir, task } of sessions(root)) {
    const key = task.repo.toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    const current = snapshot(dir, task);
    groups.get(key).push({ repo: task.repo, state: current.state, finished: current.finished,
      updatedAt: taskUpdatedAt(dir, task), work: join(dir, 'repo') });
  }
  const projects = [];
  for (const [key, items] of groups) {
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const dir = projectPath(root, key);
    const data = dir && readProject(dir, key);
    const env = dir && join(dir, 'environment');
    const works = items.filter(item => !item.finished && directory(item.work)).map(item => item.work);
    const [environment, checkouts] = await Promise.all([
      size(env && directory(env) ? [env] : [], deadline), size(works, deadline),
    ]);
    projects.push({ repo: data?.repo ?? items[0]?.repo ?? key, setup: data?.setup ?? null,
      repoInstall: works.length ? hasInstall(works[0]) : null, sizes: { environment, checkouts },
      sessions: { total: items.length, active: items.filter(item => active(item.state)).length,
        finished: items.filter(item => item.finished).length },
      updatedAt: [items[0]?.updatedAt, data?.updatedAt].filter(Boolean).sort().at(-1) ?? lstatSync(dir).mtime.toISOString() });
  }
  return { projects };
}

function setupLog(root, id) {
  const dir = join(root, 'tasks', id);
  const task = readTask(dir, id);
  if (task.workspaceKind !== undefined) return { log: '' };
  let runKey = task.run.key;
  try {
    const setup = readTaskFile(join(dir, 'setup.json'));
    if (validId(setup?.runKey)) runKey = setup.runKey;
  } catch { /* Fall back to the latest task run key when setup.json is absent or malformed. */ }
  const file = openWorkerFile(root, 'tasks', id, 'runs', runKey, 'setup.log');
  if (!file) return { log: '' };
  try {
    const length = Math.min(file.size, SETUP_LOG_TAIL_BYTES);
    const bytes = readBytes(file.fd, file.size - length, length);
    // Invalid UTF-8 can expand when decoded to replacement characters.
    return { log: textTail(bytes.toString('utf8'), SETUP_LOG_TAIL_BYTES) };
  } finally { closeSync(file.fd); }
}

export async function projects(root, req) {
  try {
    if (validProjectsRequest(req)) return await list(root);
    if (validProjectSetRequest(req) || validClearCacheRequest(req) || validDeleteProjectRequest(req)) {
      return await changeProject(root, req);
    }
    if (validFinishRequest(req) || (req?.action === 'setupLog' && validId(req.id))) {
      if (!directory(join(root, 'tasks'))) return invalid;
      if (req.action === 'setupLog') return setupLog(root, req.id);
      return await finishTask(join(root, 'tasks', req.id), req.id, req.force);
    }
    return invalid;
  } catch { return { error: 'Worker project operation failed.' }; }
}
