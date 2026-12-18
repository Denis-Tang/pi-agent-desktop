import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { listDeliveries } from './deliver.mjs';
import { readTaskFile, writeTaskFile } from './tasks.mjs';

const exec = promisify(execFile);
const fakeToken = 'this-is-only-a-fixture-api-key';
const privateDetail = 'this-is-only-a-fixture-private-error';
const packageDir = new URL('./', import.meta.url);
const fixtureGit = `
  import assert from 'node:assert/strict';
  import { mkdir, writeFile } from 'node:fs/promises';
  import { join } from 'node:path';
  export async function checkout(dir, req) {
    assert.notEqual(req.branch, req.base);
    if (req.repo === 'owner/fails') throw new Error(${JSON.stringify(privateDetail)});
    if (req.repo === 'owner/slow-checkout') {
      await writeFile(join(dir, '..', 'checkout-running'), 'yes');
      await new Promise((_, reject) => {
        if (req.signal.aborted) reject(req.signal.reason);
        else req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
      });
    }
    await mkdir(dir); // Fails on an existing repo; verifies exclusive, one-time checkout.
    await writeFile(join(dir, 'checkout-fixture.json'), JSON.stringify({ repo: req.repo, base: req.base, branch: req.branch }));
    await writeFile(join(dir, 'AGENTS.md'), 'PROJECT_CONTEXT_MUST_NOT_LOAD');
    await mkdir(join(dir, '.pi', 'extensions'), { recursive: true });
    await writeFile(join(dir, '.pi', 'settings.json'), '{"defaultTools": []}');
    await writeFile(join(dir, '.pi', 'extensions', 'forbidden.js'), "throw new Error('EXTENSION_MUST_NOT_LOAD')");
  }
`;

async function fixture(t, provider) {
  const temp = await mkdtemp(join(tmpdir(), 'pi-worker-tasks-'));
  const root = join(temp, 'root');
  const modules = join(temp, 'worker');
  const agentDir = join(root, 'agent');
  t.after(async () => { await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await mkdir(modules);
  await mkdir(agentDir, { recursive: true });
  await Promise.all(['tasks.mjs', 'run.mjs', 'deliver.mjs'].map(name => copyFile(new URL(name, packageDir), join(modules, name))));
  await writeFile(join(modules, 'git.mjs'), fixtureGit);
  const paths = [new URL('node_modules/', packageDir), new URL('../node_modules/', packageDir)];
  for (const [index, path] of paths.entries()) {
    try {
      await readFile(new URL('@earendil-works/pi-coding-agent/package.json', path));
    } catch (error) {
      if (error.code === 'ENOENT' && index < paths.length - 1) continue;
      throw error;
    }
    await symlink(fileURLToPath(path), join(modules, 'node_modules'), 'junction');
    break;
  }
  const entry = pathToFileURL(join(modules, 'tasks.mjs')).href;
  const { tasks: api } = await import(entry);
  const tasks = (req) => api(root, req);
  const rpcEnv = Object.fromEntries(['PATH', 'SystemRoot', 'LANG'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
  const rpc = async (req) => JSON.parse((await exec(process.execPath, ['--input-type=module', '-e',
    `import { tasks } from ${JSON.stringify(entry)}; console.log(JSON.stringify(await tasks(...JSON.parse(process.argv[1]))));`,
    JSON.stringify([root, req])], { env: { ...rpcEnv, HOME: temp, USERPROFILE: temp, GH_TOKEN: 'fixture-gh-token',
      OPENAI_API_KEY: 'fixture-not-exported-to-tools' }, timeout: 5_000 })).stdout);
  const seen = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      seen.push({ body, path: req.url, auth: req.headers.authorization });
      await provider?.(body, res);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500);
      res.end();
      t.diagnostic(error.message);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
    api: 'openai-completions', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    models: [{ id: 'model' }],
  } } }));
  await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ fixture: { type: 'api_key', key: fakeToken } }));
  return { rpc, tasks, seen, dir: id => join(root, 'tasks', id) };
}

function start(id = randomUUID(), fields = {}) {
  return { action: 'start', id, repo: 'owner/repo', base: 'main', model: 'fixture/model', prompt: 'first', ...fields };
}
const userText = body => {
  const content = body.messages.findLast(message => message.role === 'user')?.content;
  return Array.isArray(content) ? content.filter(part => part.type === 'text').map(part => part.text).join('\n') : content;
};

function stream(res, delta, reason, first = true) {
  if (first) res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: 'model',
    choices: [{ index: 0, delta: { ...(first ? { role: 'assistant' } : {}), ...delta }, finish_reason: reason ?? null }],
  })}\n\n`);
  if (reason) res.end('data: [DONE]\n\n');
}

async function until(fn, expected, timeout = 15_000) {
  const end = Date.now() + timeout;
  let current;
  do {
    current = await fn();
    if (expected(current)) return current;
    if (current?.state === 'failed') break;
    await delay(40);
  } while (Date.now() < end);
  assert.fail(`Unexpected final observation: ${JSON.stringify(current)}`);
}

const terminal = item => ['completed', 'failed', 'stopped'].includes(item.state);

test('a status reader overlapping the first rename cannot lose the final task snapshot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-worker-progress-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'progress.json');
  const running = { state: 'running', output: 'Working' };
  const done = { state: 'completed', output: 'Ready.' };
  writeTaskFile(path, running);
  const rename = fs.renameSync;
  let first = true;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    assert.deepEqual(readTaskFile(path), running);
    if (!first) return rename(from, to);
    first = false;
    // Hold the same read handle as readFileSync across exactly one real rename.
    const reader = fs.openSync(path, 'r');
    try { rename(from, to); }
    finally { fs.closeSync(reader); }
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  writeTaskFile(path, done);
  assert.equal(first, false);
  assert.deepEqual(readTaskFile(path), done);
  assert.deepEqual(fs.readdirSync(dir), ['progress.json']);
});

test('detached task survives RPC exit, streams and resumes one persistent SDK conversation', { timeout: 45_000 }, async (t) => {
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  t.after(finish);
  const { rpc, tasks, seen, dir } = await fixture(t, async (body, res) => {
    if (userText(body) === 'first') {
      stream(res, { content: 'First chunk' });
      await gate;
      stream(res, { content: ' and reply.' }, 'stop', false);
    } else {
      stream(res, { content: 'Second reply.' }, 'stop');
    }
  });
  const req = start();
  const { id } = req;
  assert.deepEqual(await tasks({ action: 'list' }), { tasks: [] });
  const initial = await rpc(req); // Returns only after the submitting Node process is gone.
  assert.equal(initial.branch, 'main');
  assert.equal(initial.state, 'starting');
  const status = () => tasks({ action: 'status', id });
  await until(status, item => item.state === 'running' && item.output === 'First chunk');
  assert.equal((await tasks(req)).id, id);
  await assert.rejects(tasks({ action: 'send', id, requestId: randomUUID(), prompt: 'busy' }), /still active/);
  finish();
  assert.equal((await until(status, terminal)).output, 'First chunk and reply.');
  assert.deepEqual(JSON.parse(await readFile(join(dir(id), 'repo', 'checkout-fixture.json'), 'utf8')),
    { repo: 'owner/repo', base: 'main' });
  assert.ok(!JSON.stringify(seen[0].body).includes('PROJECT_CONTEXT_MUST_NOT_LOAD'));
  assert.equal(seen[0].auth, `Bearer ${fakeToken}`);
  assert.equal(seen[0].path, '/v1/chat/completions');

  const send = { action: 'send', id, requestId: randomUUID(), prompt: 'continue' };
  await Promise.all([tasks(send), tasks(send), tasks(send)]);
  const done = await until(status, terminal);
  assert.equal(done.state, 'completed');
  assert.equal(done.output, 'Second reply.');
  assert.deepEqual(await tasks(send), done);
  assert.equal(seen.length, 2);
  const history = JSON.stringify(seen[1].body.messages);
  assert.match(history, /First chunk and reply\./);
  assert.match(history, /continue/);
  assert.equal((await tasks({ action: 'list' })).tasks[0].id, id);
  const session = await readFile(join(dir(id), 'session.jsonl'), 'utf8');
  assert.equal(session.split('\n').filter(line => line.includes('"role":"user"')).length, 2);
  const other = start(randomUUID(), { repo: 'owner/other', prompt: 'new task' });
  await tasks(other);
  assert.equal((await until(() => tasks({ action: 'status', id: other.id }), terminal)).state, 'completed');
  assert.doesNotMatch(JSON.stringify(seen[2].body.messages), /First chunk and reply\./);
  assert.equal((await tasks({ action: 'list' })).tasks.length, 2);
  assert.equal(await readFile(join(dir(id), 'session.jsonl'), 'utf8'), session);
});

test('stop, interruption and duplicate follow-ups do not replay turns', { timeout: 45_000 }, async (t) => {
  const { tasks, dir, seen } = await fixture(t, async (body, res) => {
    if (['hold', 'crash'].includes(userText(body))) return stream(res, { content: 'Working' });
    stream(res, { content: 'Ready.' }, 'stop');
  });
  const req = start(randomUUID(), { branch: 'topic/new' });
  const { id } = req;
  await tasks(req);
  const status = () => tasks({ action: 'status', id });
  assert.equal((await until(status, terminal)).state, 'completed');
  assert.deepEqual(JSON.parse(await readFile(join(dir(id), 'repo', 'checkout-fixture.json'), 'utf8')),
    { repo: 'owner/repo', base: 'main', branch: 'topic/new' });
  const send = (prompt) => ({ action: 'send', id, requestId: randomUUID(), prompt });
  const stopTurn = send('hold');
  await tasks(stopTurn);
  await until(status, item => item.output === 'Working');
  await tasks({ action: 'stop', id });
  assert.equal((await until(status, terminal)).state, 'stopped');
  assert.equal((await tasks(stopTurn)).state, 'stopped');
  const crashTurn = send('crash');
  await tasks(crashTurn);
  await until(status, item => item.output === 'Working');
  const { run } = JSON.parse(await readFile(join(dir(id), 'task.json'), 'utf8'));
  process.kill(run.pid, 'SIGKILL'); // Only a process spawned by this isolated test fixture.
  assert.match((await until(status, terminal)).error, /interrupted/);
  assert.equal((await tasks(crashTurn)).state, 'failed');
  await tasks(send('recovered'));
  assert.equal((await until(status, terminal)).state, 'completed');
  assert.equal(seen.filter(event => userText(event.body) === 'hold').length, 1);
  assert.equal(seen.filter(event => userText(event.body) === 'crash').length, 1);
});

test('stop reaches an in-progress checkout without starting Pi', { timeout: 15_000 }, async (t) => {
  const { tasks, seen, dir } = await fixture(t);
  const req = start(randomUUID(), { repo: 'owner/slow-checkout' });
  const { id } = req;
  await tasks(req);
  await until(() => readFile(join(dir(id), 'checkout-running'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  }), item => item === 'yes');
  await tasks({ action: 'stop', id });
  const done = await until(() => tasks({ action: 'status', id }), terminal);
  assert.equal(done.state, 'stopped');
  assert.equal(seen.length, 0);
  await assert.rejects(tasks({ action: 'send', id, requestId: randomUUID(), prompt: 'retry' }), /not ready/);
});

test('real SDK tools keep publishing out of the shell and do not pass credentials to it', { timeout: 20_000 }, async (t) => {
  const toolCalls = [
    ['bash', { command: 'git push origin HEAD' }],
    ['bash', { command: 'gh pr create' }],
    ['bash', { command: 'gh pr merge 12' }],
    ['read', { path: '../../../agent/auth.json' }],
    ['bash', { command: 'printf "%s|%s|%s" "${GH_TOKEN-unset}" "${OPENAI_API_KEY-unset}" "$HOME"' }],
    ['write', { path: 'change.txt', content: 'local change' }],
    ['deliver_outputs', { items: [{ path: 'checkout-fixture.json' }] }],
  ];
  const { rpc, tasks, seen, dir } = await fixture(t, async (body, res) => {
    if (body.messages.some(message => message.role === 'tool')) {
      stream(res, { content: 'Tools checked.' }, 'stop');
    } else {
      stream(res, { tool_calls: toolCalls.map(([name, args], index) => ({ index, id: `call_${index}`,
        type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) }, 'tool_calls');
    }
  });
  const req = start();
  await rpc(req);
  const done = await until(() => tasks({ action: 'status', id: req.id }), terminal);
  assert.equal(done.state, 'completed');
  const tools = seen[1].body.messages.filter(message => message.role === 'tool').map(message => JSON.stringify(message.content));
  assert.equal(tools.length, toolCalls.length);
  for (const result of tools.slice(0, 3)) assert.match(result, /forbidden in the Worker shell/);
  assert.match(tools[3], /ordinary, non-credential file/);
  assert.match(tools[4], /unset\|unset\|.*home-/);
  assert.match(tools[6], /registered|已登记/i);
  assert.ok(seen[0].body.tools.some(tool => tool.function.name === 'deliver_outputs'));
  // This checkout fixture has no Git metadata. Packaging must not fail the turn.
  const { run } = JSON.parse(await readFile(join(dir(req.id), 'task.json'), 'utf8'));
  const progress = JSON.parse(await readFile(join(dir(req.id), 'runs', run.key, 'progress.json'), 'utf8'));
  assert.equal(progress.deliveryError, 'Could not package outputs.');
  assert.ok(!JSON.stringify(seen).includes('fixture-gh-token'));
  assert.ok(!JSON.stringify(seen).includes('fixture-not-exported-to-tools'));
  assert.equal(await readFile(join(dir(req.id), 'repo', 'change.txt'), 'utf8'), 'local change');
});

test('runner snapshots completed and failed turns before final status, never stopped turns', { timeout: 40_000 }, async t => {
  const req = start(randomUUID(), { branch: 'demo' });
  let head;
  const { tasks, dir } = await fixture(t, async (body, res) => {
    const prompt = userText(body);
    if (prompt === 'first' && !head) {
      // A detached empty tree supplies a real Git object for rev-parse and
      // status without creating a commit or branch in the temporary checkout.
      const env = Object.fromEntries(['PATH', 'SystemRoot'].map(key => [key, process.env[key]]));
      const git = args => exec('git', args, { cwd: repo, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
      await git(['init', '-q']);
      head = (await git(['write-tree'])).stdout.trim();
      await writeFile(join(repo, '.git', 'HEAD'), head + '\n');
      await writeFile(join(repo, 'first.png'), 'preview');
      const args = { title: 'Demo', items: [{ path: 'checkout-fixture.json' }] };
      return stream(res, { tool_calls: [{ index: 0, id: 'register', type: 'function',
        function: { name: 'deliver_outputs', arguments: JSON.stringify(args) } }] }, 'tool_calls');
    }
    if (prompt === 'first') return stream(res, { content: 'Ready' }, 'stop');
    await writeFile(join(repo, prompt + '.png'), 'preview');
    if (prompt === 'hold') return stream(res, { content: 'Working' });
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: privateDetail } }));
  });
  const { id } = req;
  const repo = join(dir(id), 'repo');
  const status = () => tasks({ action: 'status', id });
  const send = prompt => tasks({ action: 'send', id, requestId: randomUUID(), prompt });
  await tasks(req);
  assert.equal((await until(status, terminal)).state, 'completed');
  const [first] = await listDeliveries(dir(id));
  assert.equal(req.branch, 'demo');
  assert.deepEqual(first.source, { branch: 'HEAD', head, dirty: true });
  assert.equal(first.title, 'Demo');
  assert.deepEqual(first.items.map(item => [item.path, item.origin]), [['checkout-fixture.json', 'declared'], ['first.png', 'auto']]);
  await send('fail');
  assert.equal((await until(status, terminal)).state, 'failed');
  const deliveries = await listDeliveries(dir(id));
  assert.equal(deliveries.length, 2);
  assert.deepEqual(deliveries[0].source, first.source);
  assert.deepEqual(deliveries[0].items.map(item => item.path), ['fail.png']);
  await send('hold');
  await until(status, item => item.output === 'Working');
  await tasks({ action: 'stop', id });
  assert.equal((await until(status, terminal)).state, 'stopped');
  assert.deepEqual(await listDeliveries(dir(id)), deliveries);
});

test('validation and checkout errors are safe, stable and task-local', { timeout: 20_000 }, async (t) => {
  const { tasks } = await fixture(t, (_body, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: privateDetail } }));
  });
  await assert.rejects(tasks(start('../auth')), /Invalid task ID/);
  await assert.rejects(tasks(start(undefined, { branch: 'a/../b' })), /Invalid branch/);
  await assert.rejects(tasks(start(undefined, { repo: 'https://example.invalid' })), /Invalid repository/);
  await assert.rejects(tasks(start(undefined, { model: 'missing-provider' })), /Invalid model/);
  const req = start(randomUUID(), { repo: 'owner/fails' });
  await tasks(req);
  const failed = await until(() => tasks({ action: 'status', id: req.id }), terminal);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /checkout failed/);
  assert.ok(!JSON.stringify(failed).includes(privateDetail));
  assert.deepEqual(await tasks(req), failed);
  await assert.rejects(tasks({ action: 'send', id: req.id, requestId: randomUUID(), prompt: 'retry' }), /not ready/);
  const providerFailure = start();
  await tasks(providerFailure);
  const outcome = await until(() => tasks({ action: 'status', id: providerFailure.id }), terminal);
  assert.equal(outcome.state, 'failed');
  assert.match(outcome.error, /Pi could not complete/);
  assert.ok(!JSON.stringify(outcome).includes(privateDetail));
});
