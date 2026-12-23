import assert from 'node:assert/strict';
import cp, { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fileSymlinksAvailable, linkDirectory } from '../scripts/test-platform.mjs';
import { MAX_PROJECT_CHECKOUTS, projectDir, projectLockPath, SETUP_LOG_TAIL_BYTES } from './project.mjs';
import { readTaskFile, tasks, writeTaskFile } from './tasks.mjs';
import { projects, taskLock } from './projects.mjs';

const repo = 'Owner/Test';
const mkdir = path => mkdirSync(path, { recursive: true });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe',
  env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' } }).trim();

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'pi-projects-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(home, '.pi-worker');
  mkdir(root);
  // On Linux exercise util-linux itself. Windows lacks flock, emulate contention
  // by file identity until the initiating descriptor closes.
  if (process.platform === 'win32') {
    const held = new Map();
    const { closeSync } = fs;
    const lock = t.mock.method(cp, 'spawnSync', (file, args, { stdio }) => {
      assert.equal(file, 'flock');
      const fd = stdio[3], ino = fs.fstatSync(fd, { bigint: true }).ino;
      if ([...held.values()].includes(ino)) {
        assert.ok(args.includes('-n'));
        return { status: 1 };
      }
      held.set(fd, ino);
      return { status: 0 };
    });
    const close = t.mock.method(fs, 'closeSync', fd => { held.delete(fd); closeSync(fd); });
    syncBuiltinESMExports();
    t.after(() => { lock.mock.restore(); close.mock.restore(); syncBuiltinESMExports(); });
  }
  function add(init = true) {
    const id = randomUUID(), key = randomUUID();
    const dir = join(root, 'tasks', id), work = join(dir, 'repo'), run = join(dir, 'runs', key);
    mkdir(run);
    mkdir(work);
    const task = { id, repo, branch: 'main', base: 'main', run: { key }, requests: [] };
    writeTaskFile(join(dir, 'task.json'), task);
    writeTaskFile(join(run, 'progress.json'), { state: 'completed' });
    if (init) {
      git(work, 'init', '-b', 'main');
      writeFileSync(join(work, '.gitignore'), 'ignored\n');
      writeFileSync(join(work, 'a'), 'a');
      git(work, 'add', '.');
      git(work, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'seed');
      writeTaskFile(join(dir, 'checkout.json'), { startTree: git(work, 'rev-parse', 'HEAD^{tree}') });
    }
    return { id, dir, work, run, task, finish: force => projects(root, { action: 'finish', id, force }) };
  }
  const rpc = (action, fields) => execFileSync(process.execPath, [fileURLToPath(new URL('main.mjs', import.meta.url))],
    { input: JSON.stringify({ action, ...fields }), encoding: 'utf8', timeout: 5000,
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  return { root, add, rpc, project: projectDir(root, repo), request: (action, fields) => projects(root, { action, repo, ...fields }) };
}

test('finish discards ignored files only with the checkout, preserves history and rejects mutations', async t => {
  const { add, rpc } = fixture(t);
  const { id, work, dir, finish } = add();
  writeFileSync(join(dir, 'session.jsonl'), 'abc');
  writeFileSync(join(work, 'ignored'), 'ignored');
  assert.deepEqual(JSON.parse(rpc('finish', { id })), { id, finished: true });
  assert.ok(!existsSync(work));
  assert.deepEqual(await finish(), { id, finished: true });
  for (const action of ['send', 'pr', 'merge', 'diff']) {
    assert.deepEqual(JSON.parse(rpc(action, { id })), { error: 'This work has finished. Start a new session on the same branch to continue.' });
  }
  assert.ok(rpc('history', { id, offset: 0 }).endsWith('abc'));
  assert.match(rpc('follow', { id }), /"end":true/);
});

test('staged-only content and unresolved conflicts win over a matching working tree', async t => {
  const { work, finish, id } = fixture(t).add();
  writeFileSync(join(work, 'a'), 'staged');
  git(work, 'add', 'a');
  writeFileSync(join(work, 'a'), 'a');
  assert.deepEqual(await finish(), { id, blocked: 'dirty' });
  const blob = git(work, 'rev-parse', 'HEAD:a');
  git(work, 'update-index', '--force-remove', 'a');
  execFileSync('git', ['update-index', '--index-info'], { cwd: work, input: '100644 ' + blob + ' 2\ta\n' });
  assert.deepEqual(await finish(), { id, blocked: 'dirty' });
  assert.deepEqual(await finish(true), { id, finished: true });
});

test('untracked and locally committed changes are unpushed, force never removes a live run', async t => {
  const { id, dir, work, task, run, finish } = fixture(t).add();
  writeFileSync(join(work, 'new'), 'new');
  assert.deepEqual(await finish(), { id, blocked: 'unpushed' });
  git(work, 'add', '.');
  git(work, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'local');
  assert.deepEqual(await finish(), { id, blocked: 'unpushed' });
  running(dir, task, run);
  assert.deepEqual(await finish(true), { id, blocked: 'running' });
  assert.ok(existsSync(work));
});

function running(dir, task, run) {
  const identity = process.platform === 'linux'
    ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + ':' +
      readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1).split(' ')[19] : 'alive';
  writeTaskFile(join(dir, 'task.json'), { ...task, run: { ...task.run, pid: process.pid, identity } });
  writeTaskFile(join(run, 'progress.json'), { state: 'running' });
}

test('recover finishing only after removal and project only valid setup state into snapshots', async t => {
  const { root, add } = fixture(t);
  const { id, dir, task, work } = add(false);
  const status = () => tasks(root, { action: 'status', id });
  writeTaskFile(join(dir, 'task.json'), { ...task, finishing: true });
  assert.ok(!(await status()).finished);
  rmSync(work, { recursive: true });
  writeTaskFile(join(dir, 'setup.json'), { state: 'done', phase: 'project', extra: 'hidden' });
  assert.deepEqual((await status()).setup, { state: 'done', phase: 'project' });
  assert.equal(readTaskFile(join(dir, 'task.json')).finished, true);
  for (const text of ['{', '{"state":"pending"}', '{"state":"failed","phase":"wrong"}']) {
    writeFileSync(join(dir, 'setup.json'), text);
    assert.equal((await status()).setup, undefined);
  }
});

test('missing checkout without a finish intent is not proof of safety, force never follows a link', async t => {
  const { root, add } = fixture(t);
  const { work, finish, id } = add(false);
  rmSync(work, { recursive: true });
  assert.ok((await finish()).error);
  const target = join(root, 'outside');
  mkdir(target);
  writeFileSync(join(target, 'kept'), 'data');
  await linkDirectory(target, work);
  assert.ok((await finish()).error);
  assert.deepEqual(await finish(true), { id, finished: true });
  assert.equal(readFileSync(join(target, 'kept'), 'utf8'), 'data');
});

test('project settings, case folding, sizes, checkout install and du timeout', async t => {
  const { add, request, project, root } = fixture(t);
  assert.ok((await request('projectSet', { setup: '' })).error);
  assert.deepEqual(await request('projectSet', { setup: 'echo ready' }), { ok: true });
  const settings = join(project, 'project.json');
  const first = readTaskFile(settings);
  assert.equal(first.setup, 'echo ready');
  assert.ok(existsSync(projectLockPath(root, repo)));
  const list = async () => (await request('projects')).projects;
  assert.equal((await list())[0].repoInstall, null);
  assert.deepEqual(await request('projectSet', { repo: repo.toLowerCase(), setup: null }), { ok: true });
  assert.equal(readTaskFile(settings).createdAt, first.createdAt);
  assert.ok(!('setup' in readTaskFile(settings)));
  const old = add(false);
  await old.finish(true);
  const { work } = add(false);
  mkdir(join(work, '.agents'));
  writeFileSync(join(work, '.agents', 'environment.json'), '{"install":"true"}');
  mkdir(join(project, 'environment'));
  writeFileSync(join(project, 'environment', 'file'), Buffer.alloc(8192));
  const [item] = await list();
  assert.deepEqual(item.sessions, { total: 2, active: 0, finished: 1 });
  assert.equal(item.repoInstall, true);
  assert.ok(item.sizes.environment > 0 && item.sizes.checkouts > 0);
  const { execFile } = cp;
  const du = t.mock.method(cp, 'execFile', (file, args, options, callback) => {
    assert.equal(file, 'du');
    assert.ok(options.timeout > 0 && options.timeout <= 20000);
    if (args.at(-1) === work) return callback(new Error('timeout'));
    return execFile(file, args, options, callback);
  });
  syncBuiltinESMExports();
  t.after(() => { du.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual((await list())[0].sizes, { environment: item.sizes.environment, checkouts: null });
});

test('destructive operations preflight every lock and running state, then preserve tools or transcripts', { timeout: 15000 }, async t => {
  const { root, project, add, request } = fixture(t);
  const a = add(false), b = add(false);
  const env = join(project, 'environment'), cache = join(env, 'cache'), tools = join(env, 'tools');
  mkdir(cache);
  mkdir(tools);
  writeFileSync(join(cache, 'a'), 'cache');
  writeFileSync(join(tools, 'b'), 'tools');
  writeFileSync(join(a.dir, 'session.jsonl'), 'history');
  mkdir(join(a.dir, 'deliveries'));
  assert.ok((await request('deleteProject', { confirm: repo.toLowerCase() })).error);
  const clear = () => request('clearCache');
  const remove = () => request('deleteProject', { confirm: repo });
  const fd = taskLock(root, b.id);
  try {
    for (const result of await Promise.all([clear(), remove()])) assert.match(result.error, /busy/);
    assert.ok(existsSync(a.work) && existsSync(join(cache, 'a')));
  } finally { fs.closeSync(fd); }
  running(b.dir, b.task, b.run);
  for (const action of [remove, clear]) assert.match((await action()).error, /busy/);
  assert.ok(existsSync(a.work) && existsSync(join(cache, 'a')));
  writeTaskFile(join(b.run, 'progress.json'), { state: 'completed' });
  assert.deepEqual(await clear(), { ok: true });
  assert.ok(!existsSync(join(cache, 'a')) && existsSync(join(tools, 'b')));
  assert.deepEqual(await remove(), { ok: true });
  assert.ok(!existsSync(a.work) && !existsSync(b.work) && !existsSync(project));
  assert.ok(existsSync(join(a.dir, 'session.jsonl')) && existsSync(join(a.dir, 'deliveries')));
  assert.equal(readTaskFile(join(b.dir, 'task.json')).finished, true);
});

test('setupLog reads only the latest bounded tail and refuses links, including parent directories', async t => {
  const { add, request, project, root } = fixture(t);
  const { run, id } = add(false);
  const log = join(run, 'setup.log');
  writeFileSync(log, 'prefix' + 'z'.repeat(SETUP_LOG_TAIL_BYTES));
  assert.deepEqual(await request('setupLog', { id }), { log: 'z'.repeat(SETUP_LOG_TAIL_BYTES) });
  writeFileSync(log, Buffer.concat([Buffer.alloc(SETUP_LOG_TAIL_BYTES, 255), Buffer.from('end')]));
  const { log: text } = await request('setupLog', { id });
  assert.ok(Buffer.byteLength(text) <= SETUP_LOG_TAIL_BYTES && text.endsWith('end'));
  rmSync(log);
  if (fileSymlinksAvailable) fs.symlinkSync(join(run, 'progress.json'), log, 'file');
  else await linkDirectory(root, log);
  assert.deepEqual(await request('setupLog', { id }), { error: 'Worker project operation failed.' });
  assert.ok((await request('setupLog', { id: '..' })).error);
  mkdir(project);
  await linkDirectory(root, join(project, 'environment'));
  assert.ok((await request('clearCache')).error);
  assert.ok((await request('deleteProject', { confirm: repo })).error);
});

test('setupLog reads the runKey recorded in setup.json after subsequent turns advance task.run.key', async t => {
  const { add, request } = fixture(t);
  const { dir, run, id, task } = add(false);
  const turn1Key = task.run.key;
  writeFileSync(join(run, 'setup.log'), 'npm ci failed on turn 1\n');
  writeTaskFile(join(dir, 'setup.json'), { state: 'failed', phase: 'repo', runKey: turn1Key });

  // Advance task.run.key to a later turn that has no setup.log.
  const turn2Key = randomUUID();
  mkdir(join(dir, 'runs', turn2Key));
  writeTaskFile(join(dir, 'task.json'), { ...task, run: { key: turn2Key } });

  assert.deepEqual(await request('setupLog', { id }), { log: 'npm ci failed on turn 1\n' });
});

test('SSH task lock serializes a concurrent finish and send without waiting for project operations', { timeout: 20000 }, async t => {
  const { root, add, request } = fixture(t);
  const { id, finish } = add();
  const fd = taskLock(root, id);
  const removing = finish().finally(() => fs.closeSync(fd));
  async function sendAfterLock() {
    let next = taskLock(root, id);
    assert.equal(next, undefined);
    const deadline = Date.now() + 15000;
    while (next === undefined && Date.now() < deadline) {
      await delay(50);
      next = taskLock(root, id);
    }
    assert.notEqual(next, undefined);
    try { return await tasks(root, { action: 'send', id, requestId: randomUUID(), prompt: 'next' }); }
    finally { fs.closeSync(next); }
  }
  const sending = assert.rejects(sendAfterLock(), /work has finished/);
  assert.match((await request('deleteProject', { confirm: repo })).error, /busy/);
  assert.match((await request('clearCache')).error, /busy/);
  assert.deepEqual(await removing, { id, finished: true });
  await sending;
});

test('starting past the limit skips locked and changed checkouts and finishes the oldest safe one', async t => {
  const { root, add } = fixture(t);
  const busy = add(), changed = add(), safe = add();
  writeFileSync(join(changed.work, 'new'), 'pending');
  [busy, changed, safe].forEach(({ run }, i) => utimesSync(join(run, 'progress.json'), i + 1, i + 1));
  for (let i = 3; i < MAX_PROJECT_CHECKOUTS; i++) add(false);
  const fd = taskLock(root, busy.id);
  const spawn = t.mock.method(cp, 'spawn', () => ({ pid: process.pid, on() {}, unref() {} }));
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); fs.closeSync(fd); });
  const id = randomUUID();
  const result = await tasks(root, { action: 'start', repo, id, base: 'main', model: 'fixture/model', prompt: 'test' });
  assert.equal(result.state, 'starting');
  assert.ok(existsSync(busy.work) && existsSync(changed.work));
  assert.ok(!existsSync(safe.work));
});
