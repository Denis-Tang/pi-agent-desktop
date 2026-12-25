import assert from 'node:assert/strict';
import childProcess, { execFile, spawnSync } from 'node:child_process';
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
import { branchName, readTaskFile, writeTaskFile } from './tasks.mjs';

const exec = promisify(execFile);
const fakeToken = 'this-is-only-a-fixture-api-key';
const privateDetail = 'this-is-only-a-fixture-private-error';
const packageDir = new URL('./', import.meta.url);
const fixtureGit = `
  import assert from 'node:assert/strict';
  import { mkdir, readdir, writeFile } from 'node:fs/promises';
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
    if (req.repo === 'owner/log-failure') {
      const runs = join(dir, '..', 'runs');
      const [key] = await readdir(runs);
      await mkdir(join(runs, key, 'streaming.json'));
    }
    await writeFile(join(dir, 'checkout-fixture.json'), JSON.stringify({ repo: req.repo, base: req.base, branch: req.branch }));
    await writeFile(join(dir, 'AGENTS.md'), 'PROJECT_CONTEXT_MUST_NOT_LOAD');
    await mkdir(join(dir, '.pi', 'extensions'), { recursive: true });
    await writeFile(join(dir, '.pi', 'settings.json'), '{"defaultTools": []}');
    await writeFile(join(dir, '.pi', 'extensions', 'forbidden.js'), "throw new Error('EXTENSION_MUST_NOT_LOAD')");
  }
  // P3: run.mjs records the tree a new checkout starts from.
  export async function checkoutStart() { return { head: 'fixture-head', tree: 'fixture-tree' }; }
`;

async function fixture(t, provider) {
  const temp = await mkdtemp(join(tmpdir(), 'pi-worker-tasks-'));
  const root = join(temp, 'root');
  const modules = join(temp, 'worker');
  const agentDir = join(root, 'agent');
  t.after(async () => { await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await mkdir(modules);
  await mkdir(agentDir, { recursive: true });
  await Promise.all(['tasks.mjs', 'run.mjs', 'deliver.mjs', 'events.mjs', 'chat.mjs', 'projects.mjs', 'project.mjs', 'history.mjs', 'environment.mjs']
    .map(name => copyFile(new URL(name, packageDir), join(modules, name))));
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
    models: [{ id: 'model', input: ['text', 'image'] }],
  } } }));
  await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ fixture: { type: 'api_key', key: fakeToken } }));
  return { rpc, tasks, seen, root, dir: id => join(root, 'tasks', id),
    projects: (await import(pathToFileURL(join(modules, 'projects.mjs')).href)).projects };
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
  assert.match(initial.branch, /^pi\/\d{4}-\d{2}-\d{2}-[a-f0-9]{4}$/);
  assert.equal(initial.state, 'starting');
  const status = () => tasks({ action: 'status', id });
  await until(status, item => item.state === 'running' && item.output === 'First chunk');
  assert.equal((await tasks(req)).id, id);
  await assert.rejects(tasks({ action: 'send', id, requestId: randomUUID(), prompt: 'busy' }), /still active/);
  finish();
  assert.equal((await until(status, terminal)).output, 'First chunk and reply.');
  assert.deepEqual(JSON.parse(await readFile(join(dir(id), 'repo', 'checkout-fixture.json'), 'utf8')),
    { repo: 'owner/repo', base: 'main', branch: initial.branch });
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

function bashCall(res, command, timeout) {
  stream(res, { tool_calls: [{ index: 0, id: 'background-shell', type: 'function',
    function: { name: 'bash', arguments: JSON.stringify({ command, timeout }) } }] }, 'tool_calls');
}

const gatedBash = 'printf started > bash-started; while ! test -f release-bash; do sleep .05; done; printf shell-output; printf done > bash-finished';

test('an explicit followUp waits; a steer yields the same Bash early, and the run reports its completion', { timeout: 25_000 }, async t => {
  let repo;
  const release = () => repo && writeFile(join(repo, 'release-bash'), '').catch(() => {});
  t.after(release);
  const { rpc, tasks, dir, seen } = await fixture(t, (body, res) => {
    const text = userText(body);
    if (!body.messages.some(message => message.role === 'tool') && text === 'first') return bashCall(res, gatedBash, 20);
    if (text.startsWith('Background shell task ')) {
      if (body.messages.at(-1).role === 'tool') return stream(res, { content: 'Reported the shell result.' }, 'stop');
      const id = /shell-[a-f0-9-]+/.exec(text)[0];
      return stream(res, { tool_calls: [{ index: 0, id: 'read-completion', type: 'function',
        function: { name: 'read_background_shell', arguments: JSON.stringify({ id }) } }] }, 'tool_calls');
    }
    stream(res, { content: `Answered ${text}.` }, 'stop');
  });
  const req = start();
  repo = join(dir(req.id), 'repo');
  const status = () => tasks({ action: 'status', id: req.id });
  const { runKey } = await rpc(req);
  const runDir = join(dir(req.id), 'runs', runKey);
  await until(() => fs.existsSync(join(repo, 'bash-started')), Boolean);
  const send = (prompt, streamingBehavior) => ({ action: 'send', id: req.id, requestId: randomUUID(), prompt,
    streamingBehavior, expectedRunKey: runKey });
  await assert.rejects(tasks(send('invalid', 'nextTurn')), /Invalid streaming behavior/);
  await assert.rejects(tasks({ ...send('stale', 'steer'), expectedRunKey: randomUUID() }), /Worker run has changed/);
  await assert.rejects(tasks({ ...send('invalid key', 'steer'), expectedRunKey: '../invalid' }), /Invalid expected run key/);
  const follow = send('follow-up', 'followUp');
  assert.equal((await rpc(follow)).runKey, runKey);
  const events = async () => (await readFile(join(runDir, 'events.jsonl'), 'utf8')).trimEnd().split('\n')
    .filter(Boolean).map(line => JSON.parse(line).event);
  await until(events, value => value.some(event => event?.type === 'queue_update' && event.followUp.includes('follow-up')));
  assert.equal(seen.length, 1, 'followUp must not yield the active Bash');
  const steer = send('steer now', 'steer');
  assert.equal((await rpc(steer)).runKey, runKey);
  assert.equal((await rpc(steer)).runKey, runKey); // Retransmitted request id is not queued twice.
  await until(status, value => value.output === 'Answered follow-up.', 5_000);
  assert.deepEqual(seen.map(({ body }) => userText(body)), ['first', 'steer now', 'follow-up']);
  assert.match(JSON.stringify(seen[1].body.messages), /shell-[a-f0-9-]+ \(bash\) is still running/);
  assert.equal((await status()).state, 'running');
  assert.equal(fs.existsSync(join(repo, 'bash-finished')), false);
  // The SDK turn is done, but the Worker is still serving this run. A new
  // message must be processed before the background command is released.
  assert.equal((await rpc(send('while idle', 'steer'))).runKey, runKey);
  await until(status, value => value.output === 'Answered while idle.', 5_000);
  assert.equal(fs.existsSync(join(repo, 'bash-finished')), false);
  await release();
  const outcome = await until(status, terminal);
  assert.equal(outcome.state, 'completed');
  assert.equal(outcome.runKey, runKey);
  assert.equal(outcome.output, 'Reported the shell result.');
  assert.equal(await readFile(join(repo, 'bash-finished'), 'utf8'), 'done');
  assert.equal(userText(seen[3].body), 'while idle');
  assert.match(userText(seen[4].body), /^Background shell task shell-[a-f0-9-]+ \(bash\) completed successfully/);
  assert.doesNotMatch(userText(seen[4].body), /shell-output/);
  assert.match(JSON.stringify(seen[5].body.messages.at(-1)), /"role":"tool".*shell-output/);
  assert.equal((await events()).filter(event => event?.type === 'message_end' && event.message.customType === 'pi-background-bash:completion').length, 1);
  assert.deepEqual(await Promise.all(fs.readdirSync(join(runDir, 'closed-inbox')).map(name =>
    readFile(join(runDir, 'closed-inbox', name), 'utf8'))), Array(3).fill('{"status":"consumed"}'));
  assert.deepEqual(await tasks(steer), outcome); // Retry on a closed inbox returns the same receipt, not a new run.
  await assert.rejects(tasks(send('late with key', 'steer')), /Worker run is closed/);
  await assert.rejects(tasks({ ...send('late without key', 'followUp'), expectedRunKey: undefined }), /Worker run is closed/);
  assert.equal((await status()).runKey, runKey);
  assert.equal(fs.readdirSync(join(dir(req.id), 'runs')).length, 1);
});

test('Bash yields automatically after ten seconds and keeps its original timeout', { timeout: 25_000 }, async t => {
  const { tasks, dir, seen } = await fixture(t, (body, res) => {
    if (userText(body) === 'first' && !body.messages.some(message => message.role === 'tool')) {
      return bashCall(res, gatedBash, 13);
    }
    stream(res, { content: /timed out/.test(userText(body)) ? 'Reported the timeout.' : 'Waiting in the background.' }, 'stop');
  });
  const req = start();
  const status = () => tasks({ action: 'status', id: req.id });
  await tasks(req);
  const repo = join(dir(req.id), 'repo');
  await until(() => fs.existsSync(join(repo, 'bash-started')), Boolean);
  const started = fs.statSync(join(repo, 'bash-started')).mtimeMs;
  const yielded = await until(status, value => value.output === 'Waiting in the background.');
  assert.equal(yielded.state, 'running');
  assert.ok(Date.now() - started >= 9500, 'the command did not wait ten seconds before yielding');
  assert.match(JSON.stringify(seen[1].body.messages), /is still running/);
  const done = await until(status, terminal);
  assert.equal(done.state, 'completed');
  assert.match(userText(seen[2].body), /timed out after 13 seconds/);
  assert.equal(done.output, 'Reported the timeout.');
  assert.equal(fs.existsSync(join(repo, 'bash-finished')), false);
});

test('stop terminates yielded Bash and archives undelivered SDK input without replaying it', { timeout: 20_000 }, async t => {
  const { tasks, dir, seen } = await fixture(t, (body, res) => {
    if (userText(body) === 'first') return bashCall(res, gatedBash, 15);
    if (userText(body) === 'please respond') return stream(res, { content: 'Ready after steer.' });
    stream(res, { content: 'Fresh message.' }, 'stop');
  });
  const req = start();
  const repo = join(dir(req.id), 'repo');
  const status = () => tasks({ action: 'status', id: req.id });
  const { runKey } = await tasks(req);
  await until(() => fs.existsSync(join(repo, 'bash-started')), Boolean);
  await tasks({ action: 'send', id: req.id, requestId: randomUUID(), prompt: 'please respond', streamingBehavior: 'steer' });
  await until(status, value => value.output === 'Ready after steer.', 5_000);
  const follow = { action: 'send', id: req.id, requestId: randomUUID(), prompt: 'save but do not replay',
    streamingBehavior: 'followUp', expectedRunKey: runKey };
  await tasks(follow);
  const runDir = join(dir(req.id), 'runs', runKey);
  await until(() => readFile(join(runDir, 'events.jsonl'), 'utf8'), value => value.includes('"followUp":["save but do not replay"]'));
  await tasks({ action: 'stop', id: req.id });
  const stopped = await until(status, terminal);
  assert.equal(stopped.state, 'stopped');
  const archive = join(runDir, 'closed-inbox');
  const receipt = fs.readdirSync(archive).find(name => name.includes(follow.requestId));
  assert.deepEqual(readTaskFile(join(archive, receipt)), { status: 'submitted', prompt: follow.prompt });
  assert.deepEqual(await tasks(follow), stopped);
  await writeFile(join(repo, 'release-bash'), '');
  await delay(250);
  assert.equal(fs.existsSync(join(repo, 'bash-finished')), false);
  assert.equal(seen.length, 2);
  await tasks({ action: 'send', id: req.id, requestId: randomUUID(), prompt: 'fresh' });
  assert.equal((await until(status, terminal)).state, 'completed');
  assert.doesNotMatch(JSON.stringify(seen[2].body.messages), /save but do not replay/);
  await assert.rejects(tasks({ ...follow, expectedRunKey: undefined }), /Worker run has changed/);
});

test('model failure archives submitted and pending messages without running them', { timeout: 20_000 }, async t => {
  const finish = Promise.withResolvers();
  t.after(finish.resolve);
  const { tasks, dir, seen } = await fixture(t, async (_, res) => {
    stream(res, { content: 'Model is working.' });
    await finish.promise;
    stream(res, {}, 'content_filter', false);
  });
  const req = start();
  const { runKey } = await tasks(req);
  const status = () => tasks({ action: 'status', id: req.id });
  const runDir = join(dir(req.id), 'runs', runKey);
  const follow = prompt => ({ action: 'send', id: req.id, requestId: randomUUID(), streamingBehavior: 'followUp',
    expectedRunKey: runKey, prompt });
  await until(status, value => value.output === 'Model is working.');
  const first = follow('queued in the SDK');
  await tasks(first);
  await until(() => readFile(join(runDir, 'events.jsonl'), 'utf8'), value => value.includes('"followUp":["queued in the SDK"]'));
  const second = follow('still in the inbox');
  await tasks(second);
  finish.resolve();
  const failed = await until(status, terminal);
  assert.equal(failed.state, 'failed');
  assert.equal(seen.length, 1);
  const archive = join(runDir, 'closed-inbox');
  const files = fs.readdirSync(archive);
  for (const [request, status] of [[first, 'submitted'], [second, 'pending']]) {
    assert.deepEqual(readTaskFile(join(archive, files.find(file => file.includes(request.requestId)))), { status, prompt: request.prompt });
    assert.deepEqual(await tasks(request), failed);
  }
  await assert.rejects(tasks(follow('late')), /Worker run is closed/);
});

test('stop reaches an in-progress checkout without starting Pi', { timeout: 15_000 }, async (t) => {
  const { tasks, seen, dir } = await fixture(t);
  const req = start(randomUUID(), { repo: 'owner/slow-checkout' });
  const { id } = req;
  await tasks(req);
  await until(() => readFile(join(dir(id), 'checkout-running'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  }), item => item === 'yes');
  const { runKey } = await tasks({ action: 'status', id });
  await assert.rejects(tasks({ action: 'send', id, requestId: randomUUID(), streamingBehavior: 'steer',
    expectedRunKey: runKey, prompt: 'not initialized' }), /Worker run is closed/);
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

test('a failed process launch also removes image data and has no events', async t => {
  const { tasks, dir } = await fixture(t);
  const mock = t.mock.method(childProcess, 'spawn', () => ({ on() {}, unref() {} }));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const req = start(undefined, { prompt: '', images: [{ mimeType: 'image/png', data: 'YQ==' }] });
  assert.equal((await tasks(req)).state, 'failed');
  const [item] = (await tasks({ action: 'list' })).tasks;
  assert.equal(item.sessionBytes, 0);
  assert.ok(!('title' in item));
  const run = join(dir(req.id), 'runs', item.runKey);
  assert.deepEqual(readTaskFile(join(run, 'request.json')), { prompt: '' });
  assert.equal(readTaskFile(join(run, 'progress.json')).lastSeq, 0);
});

test('runner publishes a static eventLogError without losing a successful model result', async t => {
  const { tasks, dir } = await fixture(t, (_, res) => stream(res, { content: 'Still completed.' }, 'stop'));
  const req = start(undefined, { repo: 'owner/log-failure' });
  await tasks(req);
  const done = await until(() => tasks({ action: 'status', id: req.id }), terminal);
  assert.equal(done.state, 'completed');
  assert.equal(done.output, 'Still completed.');
  const [{ runKey }] = (await tasks({ action: 'list' })).tasks;
  const progress = readTaskFile(join(dir(req.id), 'runs', runKey, 'progress.json'));
  assert.equal(progress.eventLogError, 'Could not record Worker events.');
  assert.ok(progress.lastSeq > 0);
});

test('images reach the SDK, requests are scrubbed, new turns rotate logs and list keeps the first title', async t => {
  const output = '好'.repeat(500) + '!';
  const { tasks, dir, seen } = await fixture(t, (_, res) => stream(res, { content: output }, 'stop'));
  const image = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
  const req = start(randomUUID(), { prompt: 'first\r\n' + '字'.repeat(220), images: [image] });
  const { id } = req;
  const folder = dir(id);
  const status = () => tasks({ action: 'status', id });
  const list = async () => (await tasks({ action: 'list' })).tasks[0];
  await tasks(req);
  const done = await until(status, terminal);
  assert.equal(done.state, 'completed');
  assert.equal(done.output, output);
  const first = await list();
  assert.equal(first.title, 'first ' + '字'.repeat(194));
  assert.equal(first.output, '好'.repeat(341) + '!');
  const run = join(folder, 'runs', first.runKey);
  assert.deepEqual(readTaskFile(join(run, 'request.json')), { prompt: req.prompt });
  const progress = readTaskFile(join(run, 'progress.json'));
  assert.ok(progress.lastSeq > 0);
  assert.equal(progress.lastSeq, readTaskFile(join(run, 'streaming.json')).seq);
  assert.equal(progress.eventLogError, undefined);
  const send = { action: 'send', id, requestId: randomUUID(), prompt: '', images: [{ type: 'image', ...image }] };
  for (const images of [[], undefined, [null], [{ ...image, type: 'text' }], [{ ...image, data: '??' }],
    [{ ...image, mimeType: 'text/plain' }], Array(11).fill(image)]) {
    await assert.rejects(tasks({ ...send, images }), /Invalid/);
    await assert.rejects(tasks(start(undefined, { prompt: '', images })), /Invalid/);
  }
  await tasks(send);
  assert.equal((await until(status, terminal)).state, 'completed');
  const second = await list();
  assert.notEqual(second.runKey, first.runKey);
  assert.equal(second.title, first.title);
  for (const name of ['events.jsonl', 'streaming.json']) assert.equal(fs.existsSync(join(run, name)), false);
  const next = join(folder, 'runs', second.runKey);
  assert.deepEqual(readTaskFile(join(next, 'request.json')), { prompt: '' });
  assert.equal(JSON.parse(fs.readFileSync(join(next, 'events.jsonl'), 'utf8').split('\n')[0]).seq, 1);
  const session = join(folder, 'session.jsonl');
  const stat = fs.statSync(session);
  assert.equal(second.sessionBytes, stat.size);
  assert.equal(second.updatedAt, new Date(Math.max(stat.mtimeMs, fs.statSync(join(next, 'progress.json')).mtimeMs)).toISOString());
  fs.utimesSync(session, 2000000000, 2000000000);
  assert.equal((await list()).updatedAt, new Date(2000000000000).toISOString());
  assert.equal(seen.length, 2);
  for (const { body } of seen) {
    const user = body.messages.findLast(m => m.role === 'user');
    assert.ok(JSON.stringify(user).includes('data:image/png;base64,' + image.data));
  }
});

test('non-GitHub sessions share a folder or get private scratch directories without GitHub or setup tools', { timeout: 40_000 }, async t => {
  const { tasks, seen, root, dir, projects } = await fixture(t, (_body, res) => stream(res, { content: 'Ready.' }, 'stop'));
  const key = randomUUID();
  const folderRepo = `pi-workspace/${key}`;
  const folder = join(root, 'workspaces', key);
  const first = start(randomUUID(), { workspaceKind: 'folder', repo: folderRepo, base: '' });
  for (const fields of [{ workspaceKind: undefined }, { workspaceKind: 'unknown' }, { workspaceKind: 'scratch' },
    { repo: folderRepo.toUpperCase() }, { repo: folderRepo + '\n' }, { repo: 'pi-workspace/../x' },
    { base: 'main' }, { branch: 'topic' }, { manualBranch: true }]) {
    await assert.rejects(tasks({ ...first, ...fields }), /Invalid repository or workspace/);
  }
  const sessionCwd = async id => JSON.parse((await readFile(join(dir(id), 'session.jsonl'), 'utf8')).split('\n')[0]).cwd;
  const completed = id => until(() => tasks({ action: 'status', id }), terminal);
  await tasks(first);
  assert.equal((await completed(first.id)).state, 'completed');
  await mkdir(join(folder, '.agents'));
  await writeFile(join(folder, '.agents', 'environment.json'), '{"install":"echo ran > setup-ran"}');
  await writeFile(join(folder, 'persist.png'), 'user data');
  const second = { ...first, id: randomUUID() };
  await tasks(second);
  assert.equal((await completed(second.id)).state, 'completed');
  assert.equal(await sessionCwd(first.id), fs.realpathSync(folder));
  assert.equal(await sessionCwd(second.id), fs.realpathSync(folder));
  assert.equal(fs.existsSync(join(folder, 'setup-ran')), false);
  assert.equal(fs.existsSync(join(root, 'projects')), false);
  for (const force of [undefined, true]) {
    assert.match((await projects(root, { action: 'finish', id: first.id, force })).error, /cannot be finished/);
  }
  assert.deepEqual(await projects(root, { action: 'projects' }), { projects: [] });
  assert.equal(await readFile(join(folder, 'persist.png'), 'utf8'), 'user data');
  assert.deepEqual(await listDeliveries(dir(second.id)), []);
  const scratch = start(randomUUID(), { workspaceKind: 'scratch', repo: `pi-scratch/${randomUUID()}`, base: undefined });
  const other = { ...scratch, id: randomUUID() };
  for (const req of [scratch, other]) {
    await tasks(req);
    assert.equal((await completed(req.id)).state, 'completed');
    assert.equal(await sessionCwd(req.id), fs.realpathSync(join(dir(req.id), 'scratch')));
  }
  const send = { action: 'send', id: scratch.id, requestId: randomUUID(), prompt: 'continue scratch' };
  await tasks(send);
  assert.equal((await completed(scratch.id)).state, 'completed');
  for (const { body } of seen) {
    assert.deepEqual(body.tools.map(tool => tool.function.name).sort(), ['bash', 'edit', 'read', 'read_background_shell', 'write']);
  }
  for (const task of (await tasks({ action: 'list' })).tasks) {
    assert.ok(branchName(task.base) && branchName(task.branch));
    assert.ok(['folder', 'scratch'].includes(task.workspaceKind));
  }
});

test('probe is 0.7.0 and main accepts a maximum-size image-only stdin request without launching a real checkout', async t => {
  const home = await mkdtemp(join(tmpdir(), 'worker-main-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const id = randomUUID();
  const run = { key: randomUUID() };
  const dir = join(home, '.pi-worker', 'tasks', id);
  await mkdir(join(dir, 'runs', run.key), { recursive: true });
  writeTaskFile(join(dir, 'task.json'), { id, run });
  writeTaskFile(join(dir, 'runs', run.key, 'progress.json'), { state: 'completed' });
  const rpc = req => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./main.mjs', import.meta.url))], {
      cwd: home, env: { HOME: home, USERPROFILE: home, PATH: home, SystemRoot: process.env.SystemRoot },
      input: JSON.stringify(req), windowsHide: true });
    assert.equal(result.status, 0);
    return JSON.parse(result.stdout);
  };
  const fullProbe = rpc({ action: 'probe' });
  assert.equal(fullProbe.version, '0.7.0');
  assert.equal(fullProbe.installed, true);
  assert.equal(typeof fullProbe.github, 'boolean');
  assert.deepEqual(rpc({ action: 'probe', versionOnly: true }), { version: '0.7.0' });
  const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(await readFile(new URL('./package-lock.json', import.meta.url), 'utf8'));
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  const image = { mimeType: 'image/png', data: Buffer.alloc(10 * 1024 * 1024).toString('base64') };
  const request = start(id, { prompt: '', images: [image, image] });
  assert.equal(rpc(request).id, id);
  assert.match(rpc({ ...request, images: [...request.images, { ...image, data: 'YQ==' }] }).error, /Invalid/);
  writeTaskFile(join(dir, 'task.json'), { id, run, workspaceKind: 'folder', repo: `pi-workspace/${id}`, base: 'workspace', branch: 'workspace' });
  for (const action of ['diff', 'prStatus', 'pr', 'merge', 'finish', 'deliveryRead']) {
    assert.ok(rpc({ action, id, force: true }).error, action);
  }
  assert.deepEqual(rpc({ action: 'deliveries', id }), { deliveries: [] });
});
