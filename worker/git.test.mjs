import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { checkout, github } from './git.mjs';

const repo = 'test-owner/test-repo';
const url = `https://github.com/${repo}.git`;
const marker = 'synthetic-secret-do-not-return';
const headRef = branch => `refs/heads/${branch}`;
const { execFile: realExecFile, execFileSync } = childProcess;
const fixtureGit = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@localhost.invalid', GIT_COMMITTER_EMAIL: 'fixture@localhost.invalid' },
}).trim();

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pi-worker-git-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'task');
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  fixtureGit(root, 'init', '-b', 'main', seed);
  await writeFile(join(seed, '.gitignore'), 'ignored\n');
  await writeFile(join(seed, 'tracked'), 'initial\n');
  fixtureGit(seed, 'add', '.');
  fixtureGit(seed, 'commit', '-m', 'initial');
  fixtureGit(seed, 'tag', 'only-a-tag');
  fixtureGit(seed, 'switch', '-c', 'existing');
  await writeFile(join(seed, 'feature'), 'existing feature\n');
  fixtureGit(seed, 'add', 'feature');
  fixtureGit(seed, 'commit', '-m', 'existing feature');
  fixtureGit(seed, 'switch', 'main');
  fixtureGit(root, 'clone', '--bare', seed, origin);

  const calls = [];
  const prs = [];
  const current = branch => fixtureGit(origin, 'rev-parse', '--verify', headRef(branch));
  const apiPR = (branch, fields = {}) => ({ number: 1, state: 'open', merged_at: null, html_url: marker,
    base: { ref: 'main', repo: { full_name: repo } },
    head: { ref: branch, sha: current(branch), repo: { full_name: repo } }, ...fields });
  const remote = {
    blockClone: undefined,
    beforePush: undefined,
    beforeMerge: undefined,
    failPost: false,
    gitCalls: [],
    handle(method, path, body) {
      const endpoint = `repos/${repo}/pulls`;
      if (method === 'GET' && path.startsWith(`${endpoint}?`)) {
        const query = new URLSearchParams(path.split('?')[1]);
        assert.equal(query.get('base'), 'main');
        return prs.filter(pr => query.get('head') === `${repo.split('/')[0]}:${pr.head.ref}`);
      }
      if (method === 'POST' && path === endpoint) {
        assert.equal(body.base, 'main');
        assert.equal(body.maintainer_can_modify, false);
        if (this.failPost) throw new Error(marker);
        const pr = apiPR(body.head);
        prs.push(pr);
        return pr;
      }
      const number = Number(path.slice(endpoint.length + 1).split('/')[0]);
      const pr = prs.find(p => p.number === number);
      if (method === 'GET' && path === `${endpoint}/${number}`) return pr;
      if (method === 'PUT' && path === `${endpoint}/${number}/merge`) {
        this.beforeMerge?.(pr);
        assert.deepEqual(Object.keys(body), ['sha']);
        if (pr.head.sha !== body.sha) throw new Error(marker);
        pr.state = 'closed';
        pr.merged_at = '2026-12-17';
        return { merged: true, sha: current('main') };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
  };
  const patch = t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    if (file === 'gh') {
      const stdin = new PassThrough();
      let input = '';
      stdin.on('data', chunk => { input += chunk; });
      stdin.on('finish', () => {
        try {
          assert.deepEqual(args.slice(0, 4), ['api', '--hostname', 'github.com', '--method']);
          const body = input ? JSON.parse(input) : undefined;
          calls.push({ method: args[4], path: args[5], body });
          callback(null, JSON.stringify(remote.handle(args[4], args[5], body)), marker);
        } catch (error) { callback(error, marker, marker); }
      });
      return { stdin };
    }
    assert.equal(file, 'git');
    let start = 0;
    while (args[start] === '-c') start += 2;
    const verb = args[start];
    if (verb === 'clone') {
      assert.equal(args.at(-2), url);
      remote.gitCalls.push({ verb, args, timeout: options.timeout });
      if (remote.blockClone) {
        const child = realExecFile(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options, callback);
        remote.blockClone(child, options.signal);
        return child;
      }
      const localArgs = [...args.slice(0, -2), origin, '.'];
      return realExecFile(file, localArgs, { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: 'file' } }, (error, out, err) => {
        if (!error) fixtureGit(options.cwd, 'remote', 'set-url', 'origin', url);
        callback(error, out, err);
      });
    }
    if (['ls-remote', 'push', 'fetch'].includes(verb)) {
      const localArgs = [...args];
      localArgs[localArgs.indexOf('origin', start + 1)] = origin;
      remote.gitCalls.push({ verb, args });
      if (verb === 'push') {
        remote.beforePush?.();
        assert.equal(args.some(arg => arg.startsWith('--force') || arg.startsWith('+')), false);
      }
      return realExecFile(file, localArgs, { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: 'file' } }, (error, out, err) => {
        if (!error && verb === 'push') {
          const branch = args.at(-1).split(':refs/heads/')[1];
          for (const pr of prs) if (pr.state === 'open' && pr.head.ref === branch) pr.head.sha = current(branch);
        }
        callback(error, out, err);
      });
    }
    return realExecFile(file, args, options, callback);
  });
  syncBuiltinESMExports();
  t.after(() => { patch.mock.restore(); syncBuiltinESMExports(); });
  return { root, dir, seed, origin, remote, prs, calls, current, apiPR };
}

const diff = (dir, task) => github(dir, { action: 'diff' }, task);
const status = (dir, task) => github(dir, { action: 'prStatus' }, task);
const publish = (dir, task, shot, options) => github(dir, { action: 'pr', title: 'Ship changes',
  expectedHead: shot.head, reviewId: shot.reviewId, ...options }, task);
const merge = (dir, task, pr) => github(dir, { action: 'merge', number: pr.number, expectedHead: pr.head }, task);
const failure = code => error => error instanceof Error && error.code === code
  && !error.message.includes(marker) && !('stdout' in error) && !('stderr' in error) && !('cause' in error);

const fromMain = { repo, base: 'main' };
const fromFeature = { repo, base: 'existing' };

test('checkout reserves a new directory, defaults to the given branch, and rejects a tag or injection', async t => {
  const { dir, root, calls, remote } = await fixture(t);
  assert.deepEqual(await checkout(dir, fromFeature), { ...fromFeature, branch: 'existing' });
  assert.equal(fixtureGit(dir, 'branch', '--show-current'), 'existing');
  assert.equal(calls.length, 0); // No gh CLI needed to clone public repos.
  const clone = remote.gitCalls[0];
  assert.equal(clone.timeout, 600_000);
  for (const option of ['--single-branch', '--no-tags', '--no-recurse-submodules']) assert.ok(clone.args.includes(option));
  assert.equal(clone.args.some(arg => arg.startsWith('--depth') || arg.startsWith('--filter')), false);
  await assert.rejects(checkout(dir, fromMain), failure('checkout_failed'));
  await assert.rejects(checkout(join(root, 'tag'), { repo, base: 'only-a-tag' }), failure('checkout_failed'));
  const count = remote.gitCalls.length;
  await assert.rejects(checkout(join(root, 'inject'), { repo: `https://other.example/${repo}`, base: 'main' }), failure('invalid_request'));
  await assert.rejects(checkout(join(root, 'inject'), { repo, base: '--upload-pack=bad' }), failure('invalid_request'));
  await assert.rejects(checkout(join(root, 'main'), { ...fromFeature, branch: 'main' }), failure('branch_conflict'));
  assert.equal(remote.gitCalls.length, count);
});

test('abort interrupts a running clone subprocess', async t => {
  const { dir, remote } = await fixture(t);
  const controller = new AbortController();
  const started = new Promise(resolve => { remote.blockClone = (child, signal) => resolve({ child, signal }); });
  const pending = checkout(dir, { ...fromMain, signal: controller.signal });
  const { child, signal } = await started;
  const closed = new Promise(resolve => child.once('close', resolve));
  assert.equal(signal, controller.signal);
  controller.abort();
  await assert.rejects(pending, failure('checkout_failed'));
  await closed;
  assert.equal(child.killed, true);
});

test('diff includes committed, staged, unstaged, untracked and binary changes against main without changing the real index', async t => {
  const { dir, calls, remote } = await fixture(t);
  const task = await checkout(dir, fromFeature);
  await writeFile(join(dir, 'staged'), 'staged line\n');
  fixtureGit(dir, 'add', 'staged');
  const index = await readFile(join(dir, '.git', 'index'));
  await writeFile(join(dir, 'tracked'), 'unstaged line\n');
  await writeFile(join(dir, 'untracked'), 'review me\n');
  await writeFile(join(dir, 'binary'), Buffer.from([0, 255]));
  await writeFile(join(dir, 'ignored'), marker);
  const shot = await diff(dir, task);
  for (const expected of ['+existing feature', '+staged line', '+unstaged line', '+review me', 'GIT binary patch']) {
    assert.ok(shot.diff.includes(expected), expected);
  }
  assert.ok(!shot.diff.includes(marker));
  assert.equal(shot.head, fixtureGit(dir, 'rev-parse', 'HEAD'));
  assert.deepEqual(shot, await diff(dir, task));
  assert.deepEqual(await readFile(join(dir, '.git', 'index')), index);
  await writeFile(join(dir, 'untracked'), 'not reviewed\n');
  await assert.rejects(publish(dir, task, shot), failure('stale_review'));
  assert.ok(remote.gitCalls.every(call => ['clone', 'fetch'].includes(call.verb)));
  assert.equal(calls.length, 0);
});

test('main requires a topic branch; successful PR is tracked and merge uses the exact head', async t => {
  const { dir, current, calls, remote, prs } = await fixture(t);
  const task = await checkout(dir, fromMain);
  const initial = current('main');
  assert.deepEqual(await status(dir, task), { state: 'none' });
  await writeFile(join(dir, 'tracked'), 'reviewed\n');
  const shot = await diff(dir, task);
  await assert.rejects(publish(dir, task, shot), failure('branch_required'));
  await assert.rejects(publish(dir, task, shot, { branch: 'Main' }), failure('branch_conflict'));
  await assert.rejects(publish(dir, task, shot, { branch: 'bad:main' }), failure('invalid_request'));
  const branch = "topic/with'quote";
  const pr = await publish(dir, task, shot, { branch, body: "one\ntwo $(not a command)" });
  assert.deepEqual(pr, { number: 1, url: `https://github.com/${repo}/pull/1`, head: current(branch), state: 'open' });
  assert.deepEqual(await status(dir, task), pr);
  assert.equal(current('main'), initial);
  assert.equal(fixtureGit(dir, 'rev-parse', 'HEAD'), initial);
  assert.equal(fixtureGit(dir, 'status', '--porcelain'), 'M tracked');
  assert.equal(calls.find(call => call.method === 'POST').body.body, "one\ntwo $(not a command)");
  await assert.rejects(merge(dir, task, { ...pr, head: initial }), failure('stale_pr'));
  prs[0].base.ref = 'other';
  await assert.rejects(merge(dir, task, pr), failure('wrong_pr'));
  prs[0].base.ref = 'main';
  prs[0].head.repo.full_name = 'other-owner/test-repo';
  await assert.rejects(merge(dir, task, pr), failure('wrong_pr'));
  prs[0].head.repo.full_name = repo;
  assert.equal(calls.filter(call => call.method === 'PUT').length, 0);
  remote.beforeMerge = p => { p.head.sha = initial; };
  await assert.rejects(merge(dir, task, pr), failure('merge_failed'));
  prs[0].head.sha = pr.head;
  remote.beforeMerge = undefined;
  assert.deepEqual(await merge(dir, task, pr), { ...pr, state: 'merged' });
  assert.deepEqual(await status(dir, task), { ...pr, state: 'merged' });
});

test('existing feature stays on the same branch and fast-forwards into a PR targeting main', async t => {
  const { dir, current, origin, calls, remote } = await fixture(t);
  const task = await checkout(dir, fromFeature);
  const old = current('existing');
  const oldMain = current('main');
  const shot = await diff(dir, task);
  const pr = await publish(dir, task, shot); // Existing commits are already published; no empty push/commit.
  assert.equal(pr.head, old);
  assert.equal(remote.gitCalls.filter(call => call.verb === 'push').length, 0);
  await writeFile(join(dir, 'tracked'), 'first update\n');
  const newShot = await diff(dir, task);
  const updated = await publish(dir, task, newShot);
  assert.notEqual(updated.head, old);
  assert.equal(updated.number, pr.number);
  assert.equal(current('existing'), updated.head);
  assert.equal(fixtureGit(origin, 'rev-parse', `${updated.head}^1`), old);
  assert.equal(current('main'), oldMain);
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  assert.equal(calls.find(call => call.method === 'POST').body.head, 'existing');
});

test('refuses an advanced existing feature and an advertised new-branch race even when the push could fast-forward', async t => {
  const { dir, root, origin, seed, current, calls, remote } = await fixture(t);
  const task = await checkout(dir, fromFeature);
  await writeFile(join(dir, 'tracked'), 'reviewed change\n');
  const shot = await diff(dir, task);
  fixtureGit(seed, 'switch', 'existing');
  await writeFile(join(seed, 'newer'), 'other update\n');
  fixtureGit(seed, 'add', '.');
  fixtureGit(seed, 'commit', '-m', 'concurrent update');
  fixtureGit(seed, 'push', origin, 'existing');
  const remoteHead = current('existing');
  await assert.rejects(publish(dir, task, shot), failure('branch_conflict'));
  assert.equal(current('existing'), remoteHead);
  assert.equal(calls.length, 0);

  const dir2 = join(root, 'other');
  const task2 = await checkout(dir2, { ...fromMain, branch: 'racing-branch' });
  await writeFile(join(dir2, 'tracked'), 'reviewed change\n');
  const shot2 = await diff(dir2, task2);
  remote.beforePush = () => fixtureGit(origin, 'update-ref', headRef('racing-branch'), current('main'));
  await assert.rejects(publish(dir2, task2, shot2), failure('publish_failed'));
  assert.equal(current('racing-branch'), current('main'));
  assert.equal(calls.filter(call => call.method === 'POST').length, 0);
});

test('an upstream main change invalidates approval; reviewing again refreshes main without publishing', async t => {
  const { dir, origin, seed, calls, remote } = await fixture(t);
  const task = await checkout(dir, fromMain);
  await assert.rejects(publish(dir, task, await diff(dir, task), { branch: 'topic' }), failure('no_changes'));
  await writeFile(join(dir, 'tracked'), 'reviewed\n');
  const old = await diff(dir, task);
  await writeFile(join(seed, 'new-main-file'), 'from another PR\n');
  fixtureGit(seed, 'add', 'new-main-file');
  fixtureGit(seed, 'commit', '-m', 'main advance');
  fixtureGit(seed, 'push', origin, 'main');
  await assert.rejects(publish(dir, task, old, { branch: 'topic' }), failure('stale_review'));
  assert.equal(calls.length, 0);
  assert.equal(remote.gitCalls.filter(call => call.verb === 'push').length, 0);
  const refreshed = await diff(dir, task);
  assert.notEqual(refreshed.reviewId, old.reviewId);
  assert.equal(refreshed.head, old.head);
  assert.equal((await publish(dir, task, refreshed, { branch: 'topic' })).state, 'open');
});

test('wrong branch and rewritten origin are rejected before GitHub calls', async t => {
  const { dir, calls, remote } = await fixture(t);
  const task = await checkout(dir, { ...fromMain, branch: 'topic' });
  await assert.rejects(diff(dir, { ...task, repo: 'other/repo' }), failure('wrong_checkout'));
  await assert.rejects(diff(dir, { ...task, branch: 'main' }), failure('wrong_checkout'));
  fixtureGit(dir, 'config', 'url.https://elsewhere.example/.pushInsteadOf', 'https://github.com/');
  await assert.rejects(diff(dir, task), failure('wrong_checkout'));
  assert.equal(calls.length, 0);
  assert.equal(remote.gitCalls.length, 1);
});

test('a failed PR response is sanitized; retry recovers the immutable pushed commit without re-pushing', async t => {
  const { dir, remote, current } = await fixture(t);
  const task = await checkout(dir, fromMain);
  await writeFile(join(dir, 'new'), 'create a PR\n');
  const shot = await diff(dir, task);
  remote.failPost = true;
  await assert.rejects(publish(dir, task, shot, { branch: 'recover' }), failure('github_failed'));
  const first = current('recover');
  remote.failPost = false;
  const pr = await publish(dir, task, shot);
  assert.equal(pr.head, first);
  assert.equal(remote.gitCalls.filter(call => call.verb === 'push').length, 1);
});

for (const afterPush of ['finish', 'merge', 'edit then merge']) {
  test('legacy full clone: confirmed publication then ' + afterPush, async t => {
    const { root } = await fixture(t);
    const { randomUUID } = await import('node:crypto');
    const { mkdir } = await import('node:fs/promises');
    const { readTaskFile, writeTaskFile } = await import('./tasks.mjs');
    const { projects } = await import('./projects.mjs');
    const id = randomUUID(), key = randomUUID();
    const folder = join(root, 'tasks', id), dir = join(folder, 'repo');
    const run = join(folder, 'runs', key);
    await mkdir(run, { recursive: true });
    const task = { ...await checkout(dir, fromMain), id, run: { key } };
    writeTaskFile(join(folder, 'task.json'), task);
    writeTaskFile(join(folder, 'checkout.json'), true);
    writeTaskFile(join(run, 'progress.json'), { state: 'completed' });
    await writeFile(join(dir, 'tracked'), 'A\n');
    const pr = await publish(dir, task, await diff(dir, task), { branch: 'topic' });
    const finish = () => projects(root, { action: 'finish', id });
    if (afterPush === 'finish') {
      const path = join(dir, '.git', 'pi-worker-publication.json');
      const saved = readTaskFile(path);
      writeTaskFile(path, { ...saved, previous: null });
      assert.deepEqual(await finish(), { id, blocked: 'dirty' });
      writeTaskFile(path, saved);
      assert.deepEqual(await finish(), { id, finished: true });
    } else {
      if (afterPush === 'edit then merge') await writeFile(join(dir, 'tracked'), 'B\n');
      assert.deepEqual(await merge(dir, task, pr), { ...pr, state: 'merged' });
    }
    if (afterPush === 'edit then merge') {
      assert.deepEqual(await finish(), { id, blocked: 'dirty' });
      assert.equal(await readFile(join(dir, 'tracked'), 'utf8'), 'B\n');
    } else {
      assert.equal(readTaskFile(join(folder, 'task.json')).finished, true);
      await assert.rejects(readFile(join(dir, 'tracked')), { code: 'ENOENT' });
    }
  });
}
