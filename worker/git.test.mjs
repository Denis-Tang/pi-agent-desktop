import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { checkout, checkoutStart, finishBlocker, github } from './git.mjs';
import { finishTask, taskLock } from './projects.mjs';
import { readTaskFile, tasks, writeTaskFile } from './tasks.mjs';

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
    base: { ref: remote.base, repo: { full_name: repo } },
    head: { ref: branch, sha: current(branch), repo: { full_name: repo } }, ...fields });
  const remote = {
    base: 'main', runs: [], statuses: [],
    blockClone: undefined,
    beforePush: undefined,
    beforeMerge: undefined,
    failPost: false,
    gitCalls: [],
    handle(method, path, body) {
      const endpoint = `repos/${repo}/pulls`;
      if (method === 'GET' && path === `repos/${repo}`) return { default_branch: this.base };
      if (method === 'GET' && path.startsWith(`repos/${repo}/commits/`)) {
        const [route, query] = path.split('?');
        const page = Number(new URLSearchParams(query).get('page'));
        const runs = route.endsWith('/check-runs');
        const items = runs ? this.runs : this.statuses;
        assert.equal(route, `repos/${repo}/commits/${prs[0].head.sha}/${runs ? 'check-runs' : 'status'}`);
        return { total_count: items.length, [runs ? 'check_runs' : 'statuses']: items.slice(100 * (page - 1), 100 * page) };
      }
      if (method === 'GET' && path.startsWith(`${endpoint}?`)) {
        const query = new URLSearchParams(path.split('?')[1]);
        assert.equal(query.get('base'), this.base);
        return prs.filter(pr => query.get('head') === `${repo.split('/')[0]}:${pr.head.ref}`);
      }
      if (method === 'POST' && path === endpoint) {
        assert.equal(body.base, this.base);
        assert.equal(body.maintainer_can_modify, false);
        if (this.failPost) throw new Error(marker);
        const pr = apiPR(body.head);
        prs.push(pr);
        return pr;
      }
      const number = Number(path.slice(endpoint.length + 1).split('/')[0]);
      const pr = prs.find(p => p.number === number);
      if (method === 'PATCH' && path === `${endpoint}/${number}`) {
        assert.ok(typeof body.title === 'string' && Object.keys(body).every(key => ['title', 'body'].includes(key)));
        return Object.assign(pr, body);
      }
      if (method === 'GET' && path === `${endpoint}/${number}`) return pr;
      if (method === 'PUT' && path === `${endpoint}/${number}/merge`) {
        this.beforeMerge?.(pr);
        assert.deepEqual(Object.keys(body), ['sha']);
        if (pr.head.sha !== body.sha) throw new Error(marker);
        pr.state = 'closed';
        pr.merged_at = '2026-12-17';
        return { merged: true, sha: current(this.base) };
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

test('manual mode starts detached at the latest base, then publishes only the checked-out topic', async t => {
  const { dir, root, seed, origin, calls, remote, current } = await fixture(t);
  remote.base = 'existing';
  fixtureGit(seed, 'switch', remote.base);
  fixtureGit(seed, 'commit', '--allow-empty', '-m', 'Latest source');
  fixtureGit(origin, 'fetch', seed, `+${headRef(remote.base)}:${headRef(remote.base)}`);
  const task = await checkout(dir, { repo, base: remote.base, manualBranch: true });
  assert.deepEqual(task, { repo, base: remote.base, branch: remote.base, manualBranch: true });
  assert.equal(fixtureGit(dir, 'branch', '--show-current'), '');
  assert.equal(fixtureGit(dir, 'rev-parse', 'HEAD'), current(remote.base));
  assert.equal(fixtureGit(dir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'), remote.base);
  await writeFile(join(dir, 'tracked'), 'manual edit\n');
  const agentPublish = () => github(dir, { action: 'pr', title: 'Manual changes', body: '' }, task, { agent: true });
  await assert.rejects(agentPublish(), failure('branch_required'));
  await assert.rejects(github(dir, { action: 'pr' }, { ...task, workspaceKind: 'folder' }), failure('invalid_request'));
  await assert.rejects(checkout(join(root, 'non-git'), { repo: `PI-SCRATCH/${randomUUID()}`, manualBranch: true }), failure('invalid_request'));
  assert.equal(calls.length, 0);
  const detached = await diff(dir, task);
  assert.equal(detached.currentBranch, null);
  fixtureGit(dir, 'switch', '-c', 'topic/chosen');
  assert.equal((await diff(dir, task)).currentBranch, 'topic/chosen');
  await assert.rejects(publish(dir, task, detached), failure('stale_review'));
  fixtureGit(dir, 'add', 'tracked');
  fixtureGit(dir, 'commit', '-m', 'Agent makes a local commit');
  await assert.rejects(publish(dir, task, await diff(dir, task), { branch: 'topic/not-checked-out' }), failure('branch_conflict'));
  const pr = await agentPublish();
  assert.equal(pr.head, current('topic/chosen'));
  assert.equal(calls.find(call => call.method === 'POST').body.head, 'topic/chosen');
  assert.equal(calls.find(call => call.method === 'POST').body.base, remote.base);
  assert.deepEqual(await status(dir, task), pr);
  const merged = await github(dir, { action: 'merge' }, task, { agent: true });
  assert.equal(merged.state, 'merged');
  assert.equal(fixtureGit(dir, 'branch', '--show-current'), 'topic/chosen');
});

test('manual finish checks HEAD and all branch histories, then resumes from the confirmed published branch', async t => {
  const { root, current } = await fixture(t);
  const id = randomUUID(), key = randomUUID();
  const folder = join(root, 'tasks', id), dir = join(folder, 'repo');
  const run = join(folder, 'runs', key);
  await mkdir(run, { recursive: true });
  const task = { ...await checkout(dir, { ...fromMain, manualBranch: true }), id, run: { key }, model: 'fixture/model' };
  const { head: startHead, tree: startTree } = await checkoutStart(dir);
  const start = { startHead, startTree };
  writeTaskFile(join(folder, 'task.json'), task);
  writeTaskFile(join(folder, 'checkout.json'), start);
  writeTaskFile(join(run, 'progress.json'), { state: 'completed' });
  const taskStatus = () => tasks(root, { action: 'status', id });
  assert.equal((await taskStatus()).currentBranch, null);
  fixtureGit(dir, 'commit', '--allow-empty', '-m', 'Unpublished detached history');
  assert.equal(await finishBlocker(dir, task, start), 'unpushed');
  fixtureGit(dir, 'switch', '-c', 'topic/unpublished');
  await writeFile(join(dir, 'tracked'), 'Unpublished branch changes\n');
  fixtureGit(dir, 'add', 'tracked');
  const unpublished = fixtureGit(dir, 'commit', '-m', 'Unpublished topic');
  fixtureGit(dir, 'switch', 'main');
  assert.equal((await taskStatus()).currentBranch, 'main');
  assert.deepEqual(await finishTask(folder, id), { id, blocked: 'unpushed' });
  assert.ok(unpublished && fixtureGit(dir, 'show', '--format=', 'topic/unpublished').includes('Unpublished branch changes'));
  // Explicitly discard the fixture's unpublished branch before testing success.
  fixtureGit(dir, 'branch', '-D', 'topic/unpublished');
  fixtureGit(dir, 'switch', '-c', 'topic/published');
  assert.equal((await taskStatus()).currentBranch, 'topic/published');
  await writeFile(join(dir, 'tracked'), 'Published changes\n');
  await publish(dir, task, await diff(dir, task));
  fixtureGit(dir, 'restore', 'tracked');
  fixtureGit(dir, 'switch', 'main');
  assert.deepEqual(await finishTask(folder, id), { id, finished: true, branch: 'topic/published' });
  assert.equal((await taskStatus()).branch, 'topic/published');
  assert.equal((await tasks(root, { action: 'list' })).tasks[0].branch, 'topic/published');
  const resumed = join(root, 'resumed');
  assert.equal((await checkout(resumed, { repo, base: (await taskStatus()).branch })).base, 'topic/published');
  assert.equal(fixtureGit(resumed, 'rev-parse', 'HEAD'), current('topic/published'));
  assert.equal(await readFile(join(resumed, 'tracked'), 'utf8'), 'Published changes\n');
});

test('manualBranch tasks with local commits finish cleanly after publish and block post-publish edits or commits', async t => {
  const { root } = await fixture(t);
  const id = randomUUID(), key = randomUUID();
  const folder = join(root, 'tasks', id), dir = join(folder, 'repo');
  const run = join(folder, 'runs', key);
  await mkdir(run, { recursive: true });
  const task = { ...await checkout(dir, { ...fromMain, manualBranch: true }), id, run: { key }, model: 'fixture/model' };
  const { head: startHead, tree: startTree } = await checkoutStart(dir);
  const start = { startHead, startTree };
  writeTaskFile(join(folder, 'task.json'), task);
  writeTaskFile(join(folder, 'checkout.json'), start);
  writeTaskFile(join(run, 'progress.json'), { state: 'completed' });

  fixtureGit(dir, 'switch', '-c', 'topic/committed');
  await writeFile(join(dir, 'tracked'), 'Committed change v1\n');
  fixtureGit(dir, 'add', 'tracked');
  fixtureGit(dir, 'commit', '-m', 'Local commit 1');
  assert.equal(await finishBlocker(dir, task, start), 'unpushed');

  await publish(dir, task, await diff(dir, task));
  // Immediately after publishing the committed branch, finish must succeed without force.
  assert.equal(await finishBlocker(dir, task, start), undefined);

  // An uncommitted edit after publish must still block as dirty.
  await writeFile(join(dir, 'tracked'), 'Edited after publish\n');
  assert.equal(await finishBlocker(dir, task, start), 'dirty');

  // A new commit after publish must still block as unpushed.
  fixtureGit(dir, 'add', 'tracked');
  fixtureGit(dir, 'commit', '-m', 'Local commit 2');
  assert.equal(await finishBlocker(dir, task, start), 'unpushed');

  // Re-publishing clears the blocker and allows finishTask to succeed.
  await publish(dir, task, await diff(dir, task));
  assert.deepEqual(await finishTask(folder, id), { id, finished: true, branch: 'topic/committed' });
});

test('a file committed and then deleted before publishing still blocks finish', async t => {
  const { root } = await fixture(t);
  const dir = join(root, 'repo');
  const task = await checkout(dir, { ...fromMain, manualBranch: true });
  const { head: startHead, tree: startTree } = await checkoutStart(dir);
  const start = { startHead, startTree };
  fixtureGit(dir, 'switch', '-c', 'topic/deleted');
  await writeFile(join(dir, 'only-here'), 'Committed, never pushed\n');
  fixtureGit(dir, 'add', 'only-here');
  fixtureGit(dir, 'commit', '-m', 'Add a file');
  await rm(join(dir, 'only-here'));
  await writeFile(join(dir, 'other'), 'Pushed\n');
  await publish(dir, task, await diff(dir, task));
  assert.equal(await finishBlocker(dir, task, start), 'unpushed');

  // Committing the deletion says it is meant; publishing that clears the blocker.
  fixtureGit(dir, 'add', '-A');
  fixtureGit(dir, 'commit', '-m', 'Delete it');
  await publish(dir, task, await diff(dir, task));
  assert.equal(await finishBlocker(dir, task, start), undefined);
});

test('files added without a commit do not block finish once published', async t => {
  const { root } = await fixture(t);
  const dir = join(root, 'repo');
  const task = await checkout(dir, { ...fromMain, manualBranch: true });
  const { head: startHead, tree: startTree } = await checkoutStart(dir);
  fixtureGit(dir, 'switch', '-c', 'topic/added');
  await writeFile(join(dir, 'committed'), 'Committed\n');
  fixtureGit(dir, 'add', 'committed');
  fixtureGit(dir, 'commit', '-m', 'Add a file');
  await writeFile(join(dir, 'uncommitted'), 'Not committed, but pushed\n');
  await publish(dir, task, await diff(dir, task));
  assert.equal(await finishBlocker(dir, task, { startHead, startTree }), undefined);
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
  assert.deepEqual(await merge(dir, task, pr), { ...pr, state: 'merged', ci: '该仓库没有 CI' });
  assert.ok(!calls.some(call => call.path.includes('/commits/')));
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
  const updated = await publish(dir, task, newShot, { title: 'Revised', body: 'New details' });
  assert.deepEqual(calls.find(call => call.method === 'PATCH').body, { title: 'Revised', body: 'New details' });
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

test('start resolves the GitHub default once, keeps a separate working branch and targets develop throughout', async t => {
  const { root, dir, origin, remote, calls, current } = await fixture(t);
  remote.base = 'develop';
  fixtureGit(origin, 'branch', 'develop', 'existing');
  const spawn = t.mock.method(childProcess, 'spawn', () => ({ pid: process.pid, on() {}, unref() {} }));
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const request = { action: 'start', id: randomUUID(), repo, base: '', prompt: 'test', model: 'fixture/model' };
  const task = await tasks(root, request);
  assert.deepEqual(await tasks(root, request), task);
  assert.equal(calls.length, 1);
  assert.equal(task.base, 'develop');
  assert.match(task.branch, /^pi\/\d{4}-\d{2}-\d{2}-[a-f0-9]{4}$/);
  await checkout(dir, task);
  assert.equal(fixtureGit(dir, 'rev-parse', 'HEAD'), current('develop'));
  await writeFile(join(dir, 'tracked'), 'update\n');
  const pr = await publish(dir, task, await diff(dir, task));
  assert.equal(calls.find(call => call.method === 'POST').body.base, 'develop');
  assert.equal((await merge(dir, task, pr)).state, 'merged');
  assert.equal(calls.at(-1).body.sha, current(task.branch));
  remote.base = '../unsafe';
  await assert.rejects(tasks(root, { ...request, id: randomUUID() }), /default branch/);
});

test('CI follows the published tree and SHA, rejects incomplete or unsuccessful runs and statuses, then permits success', async t => {
  const { dir, calls, remote } = await fixture(t);
  const task = await checkout(dir, { repo, branch: 'ci' }); // legacy task without a recorded base
  const workflows = join(dir, '.github', 'workflows');
  await mkdir(workflows, { recursive: true });
  await writeFile(join(workflows, 'build.yaml'), 'name: build\n');
  const shot = await diff(dir, task);
  const pr = await publish(dir, task, shot);
  await rm(join(workflows, 'build.yaml'));
  assert.notEqual(pr.head, shot.head);
  const attempt = () => merge(dir, task, pr);
  await assert.rejects(attempt, { code: 'ci_missing', message: 'CI 尚未开始' });
  remote.runs = [{ name: 'build', status: 'in_progress', conclusion: null }];
  await assert.rejects(attempt, { code: 'ci_pending', message: /build/ });
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'action_required']) {
    remote.runs = [{ name: 'build', status: 'completed', conclusion }];
    await assert.rejects(attempt, { code: 'ci_failed', message: /build/ });
  }
  remote.runs = ['success', 'neutral', 'skipped'].map(conclusion => ({ name: conclusion, status: 'completed', conclusion }));
  remote.statuses = Array(100).fill({ context: 'lint', state: 'success' });
  remote.statuses.push({ context: 'audit', state: 'pending' });
  await assert.rejects(attempt, { code: 'ci_pending', message: /audit/ });
  remote.statuses.at(-1).state = 'error';
  remote.runs.push({ name: 'slow', status: 'in_progress' });
  await assert.rejects(attempt, { code: 'ci_failed', message: /audit/ });
  remote.runs.pop();
  await assert.rejects(attempt, { code: 'ci_failed', message: /audit/ });
  assert.ok(!calls.some(call => call.method === 'PUT'));
  remote.statuses.at(-1).state = 'success';
  assert.deepEqual(await attempt(), { ...pr, state: 'merged', ci: 'CI 已通过' });
  assert.deepEqual(calls.at(-1).body, { sha: pr.head });
});

test('agent merge checks the current GitHub head even when it advanced after publication', async t => {
  const { dir, origin, seed, remote, calls, prs, current } = await fixture(t);
  const task = await checkout(dir, { ...fromMain, branch: 'topic' });
  const agentMerge = () => github(dir, { action: 'merge' }, task, { agent: true });
  await assert.rejects(agentMerge(), failure('no_pr'));
  await writeFile(join(dir, 'tracked'), 'first change\n');
  const pr = await publish(dir, task, await diff(dir, task));
  fixtureGit(seed, 'fetch', origin, 'refs/heads/topic:refs/heads/topic');
  fixtureGit(seed, 'switch', 'topic');
  await mkdir(join(seed, '.github', 'workflows'), { recursive: true });
  await writeFile(join(seed, '.github', 'workflows', 'remote.yml'), 'name: test\n');
  fixtureGit(seed, 'add', '.');
  fixtureGit(seed, 'commit', '-m', 'remote update');
  fixtureGit(seed, 'push', origin, 'topic');
  prs[0].head.sha = current('topic');
  assert.notEqual(pr.head, current('topic'));
  await assert.rejects(merge(dir, task, pr), failure('stale_pr'));
  await assert.rejects(agentMerge(), failure('ci_missing'));
  remote.statuses = [{ context: 'remote', state: 'success' }];
  assert.equal((await agentMerge()).head, current('topic'));
  assert.deepEqual(calls.at(-1).body, { sha: current('topic') });
});

test('publisher waits for a short status lock and rechecks the stopped run after acquiring it', {
  skip: process.platform !== 'linux', timeout: 10_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-worker-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID(), key = randomUUID();
  const dir = join(root, 'tasks', id), turn = join(dir, 'runs', key);
  await mkdir(turn, { recursive: true });
  writeTaskFile(join(dir, 'task.json'), { ...fromMain, branch: 'topic', id, run: { key, pid: process.pid } });
  const child = childProcess.fork(new URL('./publish.mjs', import.meta.url), [root, id, key], {
    env: { PATH: process.env.PATH, HOME: root }, execArgv: [],
  });
  t.after(() => child.kill());
  const reply = once(child, 'message');
  const fd = taskLock(root, id);
  try {
    child.send({ action: 'pr' });
    await new Promise(resolve => setTimeout(resolve, 500));
    writeTaskFile(join(turn, 'stop.json'), true);
  } finally { closeSync(fd); }
  assert.equal((await reply)[0].code, 'invalid_request');
});

test('faux turn serializes publish and merge in authorized children and leaves the checkout live', { timeout: 60_000 }, async t => {
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import('@earendil-works/pi-ai');
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  const { run } = await import('./run.mjs');
  const { root, origin, current } = await fixture(t);
  const id = randomUUID(), key = randomUUID();
  const taskDir = join(root, 'tasks', id), dir = join(taskDir, 'repo'), turn = join(taskDir, 'runs', key);
  await mkdir(turn, { recursive: true });
  const task = await checkout(dir, { ...fromMain, branch: 'topic' });
  const faux = fauxProvider({ models: [{ id: 'local' }] });
  const create = ModelRuntime.create.bind(ModelRuntime);
  t.mock.method(ModelRuntime, 'create', async options => {
    const runtime = await create(options);
    runtime.registerNativeProvider(faux.provider);
    return runtime;
  });
  writeTaskFile(join(taskDir, 'task.json'), { ...task, id, model: faux.getModel('local').provider + '/local',
    run: { key, pid: process.pid, identity: 'test' } });
  writeTaskFile(join(taskDir, 'checkout.json'), true);
  writeTaskFile(join(turn, 'request.json'), { prompt: 'Publish and merge when green.' });
  await mkdir(join(dir, '.github', 'workflows'), { recursive: true });
  await writeFile(join(dir, '.github', 'workflows', 'test.yml'), 'name: test\n');

  // The publisher is a real child. Intercept only its CLI boundary, routing
  // Git transport to the bare repo and keeping gh entirely offline.
  const preload = join(root, 'local-github.mjs');
  await writeFile(preload, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { PassThrough } from 'node:stream';
    import assert from 'node:assert/strict';
    const origin = ${JSON.stringify(origin)};
    const { execFile, spawnSync } = cp;
    cp.spawnSync = (file, args, options) => {
      if (file === 'flock') {
        assert.deepEqual(args, ['-x', '-w', '5', '3']);
        if (process.platform === 'win32') return { status: 0 };
      }
      return spawnSync(file, args, options);
    };
    cp.execFile = (file, args, options, cb) => {
      if (file === 'git') {
        if (args.some(arg => ['fetch', 'push', 'ls-remote'].includes(arg))) args[args.indexOf('origin')] = origin;
        options.env.GIT_ALLOW_PROTOCOL = 'file';
        return execFile(file, args, options, cb);
      }
      assert.equal(file, 'gh');
      assert.equal(options.env.HOME, ${JSON.stringify(root)});
      assert.equal(options.env.GH_TOKEN, 'fixture-only');
      const stdin = new PassThrough();
      let input = '';
      stdin.on('data', chunk => { input += chunk; });
      stdin.on('finish', () => {
        const [, , , , method, path] = args;
        const reply = value => cb(null, JSON.stringify(value), 'private-diagnostic');
        if (path.includes('/pulls?')) return reply([]);
        const sha = cp.execFileSync('git', ['-C', origin, 'rev-parse', 'topic'], { encoding: 'utf8' }).trim();
        const repo = { full_name: '${repo}' };
        if (method === 'PUT') {
          assert.deepEqual(JSON.parse(input), { sha });
          return reply({ merged: true, sha: 'a'.repeat(40) });
        }
        if (path.includes('/check-runs?') && process.env.FIXTURE_WAITING) return reply({ total_count: 0, check_runs: [] });
        if (path.includes('/check-runs?')) return reply({ total_count: 1,
          check_runs: [{ name: 'build', status: 'completed', conclusion: 'success' }] });
        if (path.includes('/status?')) return reply({ total_count: 0, statuses: [] });
        return reply({ number: 7, state: 'open', head: { ref: 'topic', sha, repo }, base: { ref: 'main', repo } });
      });
      return { stdin };
    };
    syncBuiltinESMExports();
  `);
  const { fork } = childProcess;
  const order = [];
  const patch = t.mock.method(childProcess, 'fork', (entry, args, options) => {
    const waiting = order.includes('open') && !order.includes('ci_missing');
    const env = waiting ? { ...options.env, FIXTURE_WAITING: '1' } : options.env;
    const child = fork(entry, args, { ...options, env, execArgv: ['--import', pathToFileURL(preload).href] });
    order.push('start');
    child.on('message', msg => order.push(msg.progress ?? msg.state ?? msg.code));
    child.on('close', () => order.push('close'));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { patch.mock.restore(); syncBuiltinESMExports(); });
  faux.setResponses([() => fauxAssistantMessage([
    fauxToolCall('publish_pull_request', { title: 'Faux', body: 'Details' }),
    fauxToolCall('bash', { command: 'printf "%s|%s" "${GH_TOKEN-unset}" "$HOME"' }),
    fauxToolCall('merge_pull_request', {}),
  ], { stopReason: 'toolUse' }), () => fauxAssistantMessage([
    fauxToolCall('merge_pull_request', {}),
  ], { stopReason: 'toolUse' }), () => fauxAssistantMessage('done')]);
  const original = process.env;
  process.env = { PATH: original.PATH, HOME: root, USERPROFILE: root, GH_TOKEN: 'fixture-only',
    SystemRoot: original.SystemRoot, PATHEXT: original.PATHEXT };
  try { await run(root, id, key); }
  finally { process.env = original; }
  assert.equal(readTaskFile(join(turn, 'progress.json')).state, 'completed');
  assert.deepEqual(order, ['start', 'open', 'close', 'start', 'ci_missing', 'close', 'start', 'CI 已通过', 'merged', 'close']);
  const history = await readFile(join(taskDir, 'session.jsonl'), 'utf8');
  assert.doesNotMatch(history, /fixture-only|private-diagnostic/);
  const results = history.trim().split('\n').map(JSON.parse).filter(row => row.message?.role === 'toolResult')
    .map(row => row.message.content[0].text);
  assert.match(results[1], /unset\|.*home-/);
  assert.notEqual(current('topic'), fixtureGit(dir, 'rev-parse', 'HEAD'));
  assert.deepEqual(JSON.parse(results[2]), { error: 'ci_not_started', detail: 'CI 尚未开始' });
  assert.deepEqual(JSON.parse(results[3]), { ...JSON.parse(results[0]), head: current('topic'), state: 'merged',
    sha: 'a'.repeat(40), ci: 'CI 已通过' });
  assert.equal(readTaskFile(join(dir, '.git', 'pi-worker-publication.json')).state, 'merged');
  assert.ok(!readTaskFile(join(taskDir, 'task.json')).finished);
});

for (const afterPush of ['finish', 'merge', 'edit then merge']) {
  test('legacy full clone: confirmed publication then ' + afterPush, async t => {
    const { root } = await fixture(t);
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
      assert.deepEqual(await merge(dir, task, pr), { ...pr, state: 'merged', ci: '该仓库没有 CI' });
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
