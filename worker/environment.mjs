import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, join, relative, resolve, sep } from 'node:path';
import { projectDir, projectEnvironment, projectPath, REPO_ENVIRONMENT_FILE, repoInstallCommand,
  SETUP_LOG_TAIL_BYTES, SETUP_TIMEOUT_MS, validSetupScript } from './project.mjs';
import { readTaskFile, writeTaskFile } from './tasks.mjs';

/**
 * Appended to the agent's system prompt when the project environment is active.
 * Without it the "work in this checkout" policy reads as a ban on global
 * installs, and the model refuses exactly the tools P3 keeps (device run
 * 2026-12-19: `npm i -g` declined as "outside the checkout").
 */
export const PROJECT_TOOLS_NOTE = 'This checkout belongs to a persistent cloud project. Developer tools and package caches '
  + 'live in its project environment ($PI_PROJECT_ENV), which later sessions of this project reuse. Global installs '
  + '(npm i -g, pip install --user, uv tool install, cargo install, go install) already go there and stay on PATH, '
  + 'so installing tools that way is allowed and does not change the repository.';

/** The system-prompt note for this turn's tool environment ('' without a project environment). */
export function projectToolsNote(env) {
  return env?.PI_PROJECT_ENV ? PROJECT_TOOLS_NOTE : '';
}

function requireSafe(ok) {
  if (!ok) throw new Error('Invalid environment setup.');
}

function directories(root, project) {
  const base = join(project, 'environment');
  const vars = projectEnvironment(base);
  const paths = projectPath(base);
  const checked = new Set();
  requireSafe(lstatSync(root).isDirectory());
  const realRoot = realpathSync(root);
  for (const target of [...Object.values(vars), ...paths]) {
    let dir = root;
    for (const part of relative(root, target).split(sep)) {
      requireSafe(part && part !== '..');
      dir = join(dir, part);
      if (checked.has(dir)) continue;
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const stat = lstatSync(dir);
      requireSafe(stat.isDirectory() && realpathSync(dir) === join(realRoot, relative(root, dir)));
      if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
      checked.add(dir);
    }
  }
  return { vars, paths };
}

function optionalFile(root, target) {
  let path = root;
  const name = relative(root, target);
  for (const part of name.split(sep)) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    requireSafe(path === target ? stat.isFile() && stat.nlink === 1 : stat.isDirectory());
  }
  requireSafe(realpathSync(path) === join(realpathSync(root), name));
  return readFileSync(path, 'utf8');
}

export function readRepoInstall(cwd) {
  requireSafe(lstatSync(cwd).isDirectory());
  const text = optionalFile(cwd, join(cwd, REPO_ENVIRONMENT_FILE));
  if (text === undefined) return;
  const command = repoInstallCommand(text);
  if (!command) {
    const data = JSON.parse(text);
    requireSafe(data && typeof data === 'object' && !Array.isArray(data) && !('install' in data));
  }
  return command;
}

function projectScript(root, project) {
  // The repository command may have changed a parent since directory creation.
  const text = optionalFile(root, join(project, 'project.json'));
  if (text === undefined) return;
  const { setup } = JSON.parse(text);
  if (setup != null) {
    requireSafe(validSetupScript(setup));
    return setup;
  }
}

function execute(command, cwd, env, signal, timeout, capture) {
  return new Promise(resolvePhase => {
    const child = spawn('bash', ['-c', command], { cwd, env, detached: true, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    let cancelled = false, closed = false, escalation, group;
    const killGroup = sig => {
      if (process.platform === 'win32') {
        // Git Bash has its own process IDs. Match the detached group leader
        // once, since the shell can exit before the rest of its group.
        const bash = script => spawnSync('bash', ['-c', script], { env, windowsHide: true, encoding: 'utf8' });
        group ??= bash('ps').stdout?.split('\n').map(line => line.trim().split(/\s+/))
          .find(([pid, , pgid, winpid]) => pid === pgid && Number(winpid) === child.pid)?.[0];
        return /^\d+$/.test(group) && bash(`kill -${sig} -- -${group}`).status === 0;
      }
      try { process.kill(-child.pid, sig); return true; }
      catch { return false; }
    };
    const cancel = () => {
      if (cancelled || !child.pid) return;
      cancelled = true;
      if (killGroup('SIGTERM')) {
        // The leader may exit before a descendant that closed its pipes.
        escalation = setTimeout(() => {
          escalation = undefined;
          killGroup('SIGKILL');
          if (closed) resolvePhase(false);
        }, 5000);
      }
    };
    const timer = setTimeout(cancel, timeout);
    signal?.addEventListener('abort', cancel, { once: true });
    child.on('error', () => { cancelled = true; });
    child.once('close', code => {
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (escalation && killGroup(0)) return;
      clearTimeout(escalation);
      resolvePhase(!cancelled && code === 0);
    });
  });
}

// Mutate the allowlisted tool environment only after validating every path.
// Return only the failed phase to the prompt, never subprocess output.
export async function prepareEnvironment({ root, repo, taskDir, runKey, env, signal, onProgress, timeout = SETUP_TIMEOUT_MS }) {
  const file = join(taskDir, 'setup.json');
  const cwd = resolve(taskDir, 'repo');
  let phase, tail = Buffer.alloc(0);
  const save = state => writeTaskFile(file, { state, phase, runKey, updatedAt: new Date().toISOString() });
  const capture = chunk => {
    const n = SETUP_LOG_TAIL_BYTES;
    tail = chunk.length >= n ? chunk.subarray(-n) : Buffer.concat([tail.subarray(Math.max(0, tail.length + chunk.length - n)), chunk]);
  };
  let state = 'skipped';
  try {
    const project = projectDir(root, repo);
    const { vars, paths } = directories(root, project);
    Object.assign(env, vars, { PATH: [...paths, env.PATH].join(delimiter) });
    const checkout = readTaskFile(join(taskDir, 'checkout.json'));
    if (!checkout || typeof checkout !== 'object' || Array.isArray(checkout)) return;
    const prior = readTaskFile(file);
    if (!prior && checkout.setup !== 'pending') return;
    const interrupted = prior?.state === 'running' && prior.runKey !== runKey;
    if (prior && !interrupted && !['pending', 'stopped', 'interrupted'].includes(prior.state)) return;
    onProgress?.();
    for (const name of ['repo', 'project']) {
      const previous = phase;
      phase = name;
      const command = name === 'repo' ? readRepoInstall(cwd) : projectScript(root, project);
      if (!command) { phase = previous; continue; }
      signal?.throwIfAborted();
      save('running');
      const ok = await execute(command, cwd, env, signal, timeout, capture);
      state = ok ? 'done' : 'failed';
      if (!ok || signal?.aborted) break;
    }
  } catch {
    state = 'failed';
  }
  if (phase) {
    try { writeFileSync(join(taskDir, 'runs', runKey, 'setup.log'), tail, { flag: 'wx', mode: 0o600 }); }
    catch { state = 'failed'; }
  }
  if (signal?.aborted) state = 'stopped';
  save(state);
  if (state === 'failed') return phase ?? 'project';
}
