import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { prepareEnvironment, PROJECT_TOOLS_NOTE, projectToolsNote } from './environment.mjs';
import { checkoutStart } from './git.mjs';
import { projectDir, projectEnvironment, projectPath, SETUP_LOG_TAIL_BYTES } from './project.mjs';
import { run } from './run.mjs';
import { readTaskFile, writeTaskFile } from './tasks.mjs';

const windows = process.platform === 'win32';
const repo = 'Owner/Example';
const text = path => readFileSync(path, 'utf8');
function fixture(t, root = mkdtempSync(join(tmpdir(), 'worker-env-'))) {
  const id = randomUUID();
  const taskDir = join(root, 'tasks', id);
  const cwd = join(taskDir, 'repo');
  const project = projectDir(root, repo);
  const environment = join(project, 'environment');
  const setup = join(taskDir, 'setup.json');
  const checkout = join(taskDir, 'checkout.json');
  const file = join(cwd, '.agents', 'environment.json');
  mkdirSync(join(cwd, '.agents'), { recursive: true });
  mkdirSync(project, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  writeTaskFile(checkout, { setup: 'pending' });
  function turn() {
    const runKey = randomUUID();
    const dir = join(taskDir, 'runs', runKey);
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const env = { PATH: process.env.PATH, HOME: home, TMP: home, ...(windows && { SystemRoot: process.env.SystemRoot }) };
    const prepare = options => prepareEnvironment({ root, repo, taskDir, runKey, env, ...options });
    return { dir, runKey, env, home, prepare, log: join(dir, 'setup.log') };
  }
  return { root, id, taskDir, cwd, project, environment, checkout, setup, file, turn,
    state: () => readTaskFile(setup), install: install => writeTaskFile(file, { install }),
    script: setup => writeTaskFile(join(project, 'project.json'), { setup }) };
}

test('ordered phases share the project with a legacy session but keep temporary HOME', async t => {
  const a = fixture(t);
  a.install('echo repo; printf "#!/bin/sh\\necho shared\\n" > "$npm_config_prefix/bin/demo-tool" && chmod +x "$npm_config_prefix/bin/demo-tool"');
  a.script('echo project; demo-tool');
  const first = a.turn();
  await first.prepare();
  assert.equal(a.state().state, 'done');
  assert.equal(a.state().phase, 'project');
  assert.equal(text(first.log), 'repo\nproject\nshared\n');
  const b = fixture(t, a.root);
  writeTaskFile(b.checkout, true);
  b.install('exit 1');
  const { env, prepare, home } = b.turn();
  await prepare();
  assert.equal(b.state(), undefined);
  assert.equal(env.HOME, home);
  assert.equal(env.TMP, home);
  assert.equal(env.PATH, [...projectPath(a.environment), process.env.PATH].join(delimiter));
  for (const [name, path] of Object.entries(projectEnvironment(a.environment))) {
    assert.equal(env[name], path);
    assert.ok(statSync(path).isDirectory());
    if (!windows) assert.equal(statSync(path).mode & 0o777, 0o700);
  }
  assert.equal(execFileSync('bash', ['-c', 'demo-tool'], { env, encoding: 'utf8' }).trim(), 'shared');
});

test('first failure short circuits, retains bounded tail and never retries', async t => {
  const f = fixture(t);
  f.install('printf "%080000dEND" 0 >&2; exit 1');
  f.script('touch unexpected');
  const first = f.turn();
  await first.prepare();
  assert.equal(f.state().state, 'failed');
  assert.equal(f.state().phase, 'repo');
  assert.equal(text(first.log), '0'.repeat(SETUP_LOG_TAIL_BYTES - 3) + 'END');
  f.install('true');
  await f.turn().prepare();
  assert.equal(f.state().runKey, first.runKey);
  assert.ok(!existsSync(join(f.cwd, 'unexpected')));
});

test('pending and interrupted retry, same-run running and terminal states do not', async t => {
  const f = fixture(t);
  await f.turn().prepare();
  assert.equal(f.state().state, 'skipped');
  f.install('echo installed');
  for (const state of ['skipped', 'pending', 'interrupted', 'running', 'done']) {
    writeTaskFile(f.setup, { state, runKey: 'older' });
    const turn = f.turn();
    await turn.prepare();
    assert.equal(existsSync(turn.log), !['skipped', 'done'].includes(state));
    if (existsSync(turn.log)) assert.equal(f.state().state, 'done');
  }
  const turn = f.turn();
  writeTaskFile(f.setup, { state: 'running', runKey: turn.runKey });
  await turn.prepare();
  assert.ok(!existsSync(turn.log));
});

for (const part of ['', 'cache', 'tools/cargo/bin']) test('reject linked environment/' + part, async t => {
  const f = fixture(t);
  const target = join(f.environment, part);
  mkdirSync(join(target, '..'), { recursive: true });
  symlinkSync(f.cwd, target, 'junction');
  const turn = f.turn();
  await turn.prepare();
  assert.equal(f.state().state, 'failed');
  assert.equal(turn.env.PI_PROJECT_ENV, undefined);
  assert.equal(turn.env.PATH, process.env.PATH);
  assert.equal(projectToolsNote(turn.env), '');
});

for (const kind of ['directory', 'link', 'parent', 'hardlink', 'json', 'install']) test('reject repository input: ' + kind, async t => {
  const f = fixture(t);
  if (kind === 'directory') mkdirSync(f.file);
  if (kind === 'link') symlinkSync(f.project, f.file, 'junction');
  if (kind === 'parent') {
    rmSync(join(f.cwd, '.agents'), { recursive: true });
    symlinkSync(f.project, join(f.cwd, '.agents'), 'junction');
  }
  if (kind === 'hardlink') {
    f.install('echo unexpected');
    linkSync(f.file, join(f.cwd, 'other'));
  }
  if (kind === 'json') writeFileSync(f.file, '{');
  if (kind === 'install') f.install(123);
  f.script('echo unexpected');
  await f.turn().prepare();
  assert.equal(f.state().state, 'failed');
  assert.equal(f.state().phase, 'repo');
});

test('timeout kills a nested sleep even when the shell ignores TERM', async t => {
  const f = fixture(t);
  f.script("trap '' TERM; sleep 30 & " + (windows ? 'cat /proc/$!/winpid' : 'echo $!') + ' > pid; wait');
  const turn = f.turn();
  const start = Date.now();
  await turn.prepare({ timeout: 1000 });
  assert.ok(Date.now() - start < 20000);
  assert.equal(f.state().state, 'failed');
  const pid = Number(text(join(f.cwd, 'pid')));
  assert.ok(pid > 0);
  // SIGKILL leaves the orphaned sleep a zombie until init reaps it, and kill(pid, 0)
  // still succeeds on a zombie: count it as gone, and give the reap a moment.
  const gone = () => {
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return true; throw error; }
    if (windows) return false;
    try { return readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').startsWith('Z'); }
    catch { return true; }
  };
  for (let waited = 0; !gone() && waited < 3000; waited += 100) await delay(100);
  assert.ok(gone(), `nested sleep ${pid} is still running`);
});

function runner(t, f) {
  const faux = fauxProvider({ models: [{ id: 'local' }] });
  const create = ModelRuntime.create.bind(ModelRuntime);
  const calls = t.mock.method(ModelRuntime, 'create', async options => {
    const runtime = await create(options);
    runtime.registerNativeProvider(faux.provider);
    return runtime;
  });
  async function send(turn, initial = false) {
    const { runKey: key, dir } = turn;
    writeTaskFile(join(f.taskDir, 'task.json'), { id: f.id, repo, base: 'main', branch: 'main',
      model: faux.getModel('local').provider + '/local', run: { key, pid: process.pid, identity: 'test' } });
    writeTaskFile(join(dir, 'request.json'), { prompt: 'hello', initial });
    const original = process.env;
    process.env = { PATH: original.PATH, HOME: f.root, USERPROFILE: f.root, TEMP: f.root, TMP: f.root,
      ...(windows && { SystemRoot: original.SystemRoot, PATHEXT: original.PATHEXT }) };
    try { await run(f.root, f.id, key); }
    finally { process.env = original; }
    return readTaskFile(join(dir, 'progress.json'));
  }
  return { send, calls, faux };
}

test('stop prevents SDK startup, next turn retries before faux model and guards shell', async t => {
  const f = fixture(t);
  const { send, calls, faux } = runner(t, f);
  f.install('echo start > ready; sleep 45 & wait');
  const first = f.turn();
  const pending = send(first);
  const deadline = Date.now() + 8000;
  while (!existsSync(join(f.cwd, 'ready')) && Date.now() < deadline) await delay(50);
  writeTaskFile(join(first.dir, 'stop.json'), true);
  const progress = readTaskFile(join(first.dir, 'progress.json'));
  assert.equal((await pending).state, 'stopped');
  assert.equal(progress.output, '正在准备环境…');
  assert.equal(f.state().state, 'stopped');
  assert.equal(calls.mock.callCount(), 0);
  assert.equal(text(join(first.dir, 'events.jsonl')), '');
  f.install('echo complete > ready');
  const next = f.turn();
  let ready, systemPrompt;
  faux.setResponses([context => {
    ready = text(join(f.cwd, 'ready'));
    systemPrompt = JSON.stringify(context.messages.filter(message => message.role === 'system'));
    return fauxAssistantMessage(['echo "$PI_PROJECT_ENV|$HOME"', 'cat ../../projects/o/r/project.json', 'ls ../../locks/']
      .map(command => fauxToolCall('bash', { command })), { stopReason: 'toolUse' });
  }, () => fauxAssistantMessage('finished')]);
  assert.equal((await send(next)).state, 'completed');
  assert.equal(ready, 'complete\n');
  // The agent is told that global installs land in the persistent project environment.
  assert.ok(systemPrompt.includes(JSON.stringify(PROJECT_TOOLS_NOTE).slice(1, -1)), systemPrompt);
  assert.match(systemPrompt, /make repository changes only in this checkout/);
  assert.equal(f.state().state, 'done');
  const messages = text(join(f.taskDir, 'session.jsonl')).trim().split('\n').map(JSON.parse)
    .filter(row => row.message?.role === 'toolResult').map(row => row.message.content[0].text);
  assert.match(messages[0], /environment\|.*home-/);
  assert.match(messages[1], /forbidden in the Worker shell/);
  assert.match(messages[2], /forbidden in the Worker shell/);
});

test('local bare clone records tree before setup, failed script warns faux without output', async t => {
  const f = fixture(t);
  const { send, faux } = runner(t, f);
  const origin = join(f.root, 'local.git');
  const git = (...args) => execFileSync('git', args, { cwd: f.root, encoding: 'utf8',
    input: args.includes('fast-import') ? 'commit refs/heads/main\ncommitter Fixture <t@example.invalid> 1700000000 +0000\ndata 4\nseed\nM 100644 inline .gitignore\ndata 8\nignored\n\ndone\n' : '',
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      ...(windows && { SystemRoot: process.env.SystemRoot }) } }).trim();
  git('init', '-q', '--bare', '-b', 'main', origin);
  git('-C', origin, 'fast-import', '--quiet');
  rmSync(f.cwd, { recursive: true });
  rmSync(f.checkout);
  const exec = childProcess.execFile;
  const patch = t.mock.method(childProcess, 'execFile', (file, args, options, cb) => {
    if (file === 'git' && args.includes('clone')) {
      args = ['-c', 'url.' + origin.replaceAll('\\', '/') + '.insteadOf=https://github.com/' + repo + '.git', ...args];
      options.env.GIT_ALLOW_PROTOCOL = 'file';
    }
    return exec(file, args, options, cb);
  });
  syncBuiltinESMExports();
  t.after(() => { patch.mock.restore(); syncBuiltinESMExports(); });
  f.script('echo private-output; echo new > untracked; exit 1');
  faux.setResponses([() => fauxAssistantMessage('ok')]);
  const turn = f.turn();
  assert.equal((await send(turn, true)).state, 'completed');
  const startTree = git('-C', origin, 'rev-parse', 'HEAD^{tree}');
  assert.deepEqual(readTaskFile(f.checkout), { startTree, startHead: git('-C', origin, 'rev-parse', 'HEAD'), setup: 'pending' });
  const { tree } = await checkoutStart(f.cwd);
  assert.notEqual(tree, startTree);
  writeFileSync(join(f.cwd, 'ignored'), 'ignored');
  assert.equal((await checkoutStart(f.cwd)).tree, tree);
  assert.equal(git('-C', f.cwd, 'write-tree'), startTree);
  const transcript = text(join(f.taskDir, 'session.jsonl'));
  assert.match(transcript, /hello.*Environment setup failed \(project setup script\)/);
  assert.doesNotMatch(transcript, /private-output/);
  assert.equal(text(turn.log), 'private-output\n');
});

test('explicit pending setup on an object checkout retries even without the initial marker', async t => {
  const f = fixture(t);
  writeTaskFile(f.checkout, { startTree: 'tree', startHead: 'head' });
  writeTaskFile(f.setup, { state: 'pending', runKey: 'older' });
  f.install('echo retried');
  await f.turn().prepare();
  assert.equal(f.state().state, 'done');
});

test('a refused project setup file still lets the model respond with only a fixed warning', async t => {
  const f = fixture(t);
  const { send, faux } = runner(t, f);
  f.script('echo never-run');
  linkSync(join(f.project, 'project.json'), join(f.cwd, 'other'));
  faux.setResponses([() => fauxAssistantMessage('ok')]);
  assert.equal((await send(f.turn())).state, 'completed');
  assert.equal(f.state().phase, 'project');
  assert.equal(f.state().state, 'failed');
  const transcript = text(join(f.taskDir, 'session.jsonl'));
  assert.match(transcript, /Environment setup failed \(project setup script\)/);
  assert.doesNotMatch(transcript, /never-run/);
});
