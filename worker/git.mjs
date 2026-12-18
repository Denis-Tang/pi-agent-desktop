import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { finishedMessage } from './tasks.mjs';
import { finishTask } from './projects.mjs';

const messages = {
  finished: finishedMessage,
  invalid_request: 'Invalid GitHub request.',
  checkout_failed: 'Could not clone the GitHub branch into a new directory.',
  wrong_checkout: 'The task repository or checked-out branch does not match.',
  git_failed: 'Could not read or prepare the task changes.',
  stale_review: 'The task changes or base have changed. Review the diff again.',
  no_changes: 'There are no changes to publish.',
  branch_required: 'Choose a new PR branch when working on main.',
  branch_conflict: 'The PR branch is protected, already in use, or has changed remotely.',
  publish_failed: 'Push not confirmed. Check PR status before retrying.',
  github_failed: 'GitHub request failed. Check authorization or PR status before retrying.',
  wrong_pr: 'This pull request does not match the task repository and branches.',
  stale_pr: 'The pull request is no longer open at the expected head.',
  merge_failed: 'GitHub did not confirm the merge. Check PR status and required checks.',
};

class GitWorkerError extends Error {
  constructor(code) {
    super(messages[code]);
    this.code = code;
  }
}
function requireThat(ok, code) {
  if (!ok) throw new GitWorkerError(code);
}

const oid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const sameRepo = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const ref = name => `refs/heads/${name}`;
const target = 'main';
const main = name => name.toLowerCase() === target;
const existingFeature = spec => spec.branch === spec.base && !main(spec.branch);
const branchName = name => typeof name === 'string' && name.length > 0 && Buffer.byteLength(name) <= 255
  && name !== 'HEAD' && name !== '@' && !name.startsWith('-') && !name.endsWith('.')
  && !/[\p{Cc} ~^:?*\[\\]|\.\.|@\{/u.test(name)
  && name.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));

function source(input) {
  const { repo, base, branch = base } = input ?? {};
  requireThat(typeof repo === 'string' && /^(?=[a-z0-9-]{1,39}\/)[a-z0-9]+(?:-[a-z0-9]+)*\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(repo)
    && !/\.git$/i.test(repo) && branchName(base) && branchName(branch), 'invalid_request');
  requireThat(branch === base || !main(branch), 'branch_conflict');
  return { repo, base, branch, url: `https://github.com/${repo}.git` };
}

function command(file, args, { cwd, code, input, env, signal, timeout = 60_000 }) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { cwd, env, signal, timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) reject(new GitWorkerError(code));
      else resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function git(cwd, args, { code = 'git_failed', input, index, hooks, pushExpected, identity, signal, timeout } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key) && !/^GH_DEBUG$/i.test(key)));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'https',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GH_PROMPT_DISABLED: '1',
  }, index && { GIT_INDEX_FILE: index }, pushExpected && { PI_WORKER_PUSH_EXPECTED: pushExpected }, identity && {
    GIT_AUTHOR_NAME: 'Pi Worker', GIT_AUTHOR_EMAIL: 'pi-worker@localhost.invalid',
    GIT_COMMITTER_NAME: 'Pi Worker', GIT_COMMITTER_EMAIL: 'pi-worker@localhost.invalid',
  });
  return command('git', [
    '-c', `core.hooksPath=${hooks ?? '/dev/null'}`, '-c', 'core.fsmonitor=false',
    '-c', 'http.followRedirects=false', '-c', 'credential.helper=',
    '-c', 'credential.https://github.com.helper=!gh auth git-credential', ...args,
  ], { cwd, code, env, input, signal, timeout });
}

async function gh(method, path, body, code = 'github_failed') {
  try {
    const env = { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
    delete env.GH_DEBUG;
    const args = ['api', '--hostname', 'github.com', '--method', method, path];
    if (body !== undefined) args.push('--input', '-');
    return JSON.parse(await command('gh', args, { code, input: body === undefined ? undefined : JSON.stringify(body), env }));
  } catch {
    throw new GitWorkerError(code);
  }
}

export async function checkout(dir, req) {
  const spec = source(req);
  try {
    const { signal } = req;
    signal?.throwIfAborted();
    dir = resolve(dir);
    // Reserve the path exclusively; Git otherwise accepts an existing empty directory.
    await mkdir(dir, { mode: 0o700 });
    // Review fetches main separately when needed. Keep the selected branch's full history.
    await git(dir, ['clone', '--single-branch', '--no-tags', '--no-recurse-submodules', '--branch', spec.base, '--', spec.url, '.'],
      { signal, timeout: 10 * 60_000 });
    dir = await realpath(dir);
    await checkedRepo(dir, { ...spec, branch: spec.base }, signal); // A same-named tag is not a base branch.
    if (spec.branch !== spec.base) await git(dir, ['switch', '--no-track', '-c', spec.branch], { signal });
    return { repo: spec.repo, base: spec.base, branch: spec.branch };
  } catch (error) {
    if (error instanceof GitWorkerError && error.code === 'branch_conflict') throw error;
    throw new GitWorkerError('checkout_failed');
  }
}

async function checkedRepo(dir, spec, signal) {
  const code = 'wrong_checkout';
  const options = { code, signal };
  requireThat(await lstat(join(dir, '.git')).then(s => s.isDirectory(), () => false), code);
  const config = await git(dir, ['config', '--local', '--no-includes', '--name-only', '--null', '--list'], options);
  requireThat(!config.split('\0').some(key => /^(?:http\.|credential\.|include(?:if)?\.|extensions\.|remote\.origin\.(?:receivepack|proxy))/i.test(key)), code);
  const top = (await git(dir, ['rev-parse', '--show-toplevel'], options)).replace(/\r?\n$/, '');
  requireThat(resolve(top) === dir, code);
  for (const flags of [[], ['--push']]) {
    const url = (await git(dir, ['remote', 'get-url', ...flags, '--all', 'origin'], options)).replace(/\r?\n$/, '');
    const match = /^https:\/\/github\.com\/(.+)\.git$/.exec(url);
    requireThat(match && sameRepo(match[1], spec.repo), code);
  }
  requireThat((await git(dir, ['symbolic-ref', '--quiet', 'HEAD'], options)).trimEnd() === ref(spec.branch), code);
}

async function scratch(fn) {
  const path = await mkdtemp(join(tmpdir(), 'pi-worker-git-'));
  try { return await fn(path); }
  finally { await rm(path, { recursive: true, force: true }); }
}

async function revision(dir, name) {
  const sha = (await git(dir, ['rev-parse', '--verify', name])).trim();
  requireThat(oid(sha), 'git_failed');
  return sha;
}

export async function contentTree(dir, head = 'HEAD') {
  return scratch(async path => {
    const index = join(path, 'index');
    await git(dir, ['read-tree', head], { index });
    await git(dir, ['add', '--all', '--', '.'], { index });
    return (await git(dir, ['write-tree'], { index })).trim();
  });
}

export async function finishBlocker(dir, task, checkout) {
  requireThat((await lstat(join(dir, '.git'))).isDirectory(), 'wrong_checkout');
  if (await git(dir, ['ls-files', '--unmerged'])) return 'dirty';
  const head = await revision(dir, 'HEAD');
  const tree = await contentTree(dir, head);
  requireThat(oid(tree) && await revision(dir, 'HEAD') === head, 'stale_review');
  // A staged entry can match HEAD for one path and the worktree for another.
  // Intersect by path, ignoring deletions (no staged blob to lose).
  const staged = async ref => (await git(dir, ['diff', '--cached', '--no-renames', '--name-only',
    '--no-ext-diff', '--no-textconv', '--diff-filter=ACMTU', '-z', ref, '--'])).split('\0').filter(Boolean);
  const changed = new Set(await staged(head));
  if (changed.size && (await staged(tree)).some(path => changed.has(path))) return 'dirty';
  const start = checkout === true ? await revision(dir, head + '^{tree}') : checkout?.startTree;
  if (tree === start) return;
  const saved = await readPublication(join(dir, '.git', 'pi-worker-publication.json'), source(task));
  if (!saved) return 'unpushed';
  if (saved.previous !== saved.commit || tree !== await revision(dir, saved.commit + '^{tree}')) return 'dirty';
}

/** The HEAD and full content tree a new checkout starts from (P3 finish rules). */
export async function checkoutStart(dir) {
  const head = await revision(dir, 'HEAD');
  const tree = await contentTree(dir, head);
  requireThat(oid(tree) && await revision(dir, 'HEAD') === head, 'stale_review');
  return { head, tree };
}

async function snapshot(dir, spec, saved) {
  const head = await revision(dir, 'HEAD');
  const base = await revision(dir, `refs/remotes/origin/${target}`);
  const sourceTip = existingFeature(spec) ? saved?.sourceTip ?? await revision(dir, `refs/remotes/origin/${spec.branch}`) : null;
  const parent = (await git(dir, ['merge-base', base, head])).trim();
  requireThat(oid(parent) && !(await git(dir, ['ls-files', '--unmerged'])), 'git_failed');
  if (sourceTip) requireThat((await git(dir, ['merge-base', sourceTip, head])).trim() === sourceTip, 'branch_conflict');
  const tree = await contentTree(dir, head);
  requireThat(oid(tree) && await revision(dir, 'HEAD') === head, 'stale_review');
  const diff = await git(dir, ['diff', '--binary', '--full-index', '--no-color', '--no-renames', '--no-textconv', '--no-ext-diff', '--submodule=short', parent, tree, '--']);
  const reviewId = createHash('sha256').update(JSON.stringify([dir, spec.repo, spec.base, spec.branch, base, sourceTip, head, tree, diff])).digest('hex');
  return { diff, head, reviewId, base, sourceTip, parent, tree };
}

async function readPublication(path, spec) {
  const stat = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  requireThat(stat.isFile() && stat.nlink === 1 && stat.size < 4096, 'wrong_checkout');
  const data = JSON.parse(await readFile(path, 'utf8'));
  requireThat(data && sameRepo(data.repo, spec.repo) && data.base === spec.base && data.source === spec.branch
    && branchName(data.branch) && !main(data.branch) && (main(spec.branch) || data.branch === spec.branch)
    && (existingFeature(spec) ? oid(data.sourceTip) : data.sourceTip === null)
    && oid(data.commit) && (data.previous === null || oid(data.previous)), 'wrong_checkout');
  return data;
}

async function savePublication(path, data) {
  const temporary = `${path}.${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

const pulls = spec => `repos/${spec.repo}/pulls`;
function matchesPR(pr, spec, branch) {
  return pr?.base?.ref === target && pr?.head?.ref === branch
    && sameRepo(pr.base.repo?.full_name, spec.repo) && sameRepo(pr.head.repo?.full_name, spec.repo);
}
function prResult(pr, spec) {
  requireThat(Number.isSafeInteger(pr.number) && pr.number > 0 && oid(pr.head.sha)
    && ['open', 'closed'].includes(pr.state), 'github_failed');
  return { number: pr.number, url: `https://github.com/${spec.repo}/pull/${pr.number}`, head: pr.head.sha,
    state: pr.merged_at || pr.merged === true ? 'merged' : pr.state };
}
async function findPR(spec, branch) {
  if (!branch) return null;
  const query = new URLSearchParams({ state: 'all', head: `${spec.repo.split('/')[0]}:${branch}`, base: target, per_page: '100' });
  const found = await gh('GET', `${pulls(spec)}?${query}`);
  requireThat(Array.isArray(found), 'github_failed');
  const matching = found.filter(pr => matchesPR(pr, spec, branch));
  return matching.find(pr => pr.state === 'open') ?? matching[0] ?? null;
}

async function push(dir, branch, commit, previous) {
  // Ordinary push permits fast-forwards. Also require the advertised old tip to
  // match our prior observation, including creation, without using force/lease.
  await scratch(async path => {
    const destination = ref(branch);
    const expected = previous ?? '0'.repeat(40);
    await writeFile(join(path, 'pre-push'), '#!/bin/sh\n' +
      'IFS=" " read -r local_ref local_sha remote_ref remote_sha || exit 1\n' +
      '[ "$local_sha $remote_ref $remote_sha" = "$PI_WORKER_PUSH_EXPECTED" ] || exit 1\n' +
      'if IFS= read -r extra; then exit 1; fi\n', { mode: 0o700 });
    await git(dir, ['push', '--porcelain', '--no-follow-tags', '--no-signed', '--recurse-submodules=no', 'origin', `${commit}:${destination}`],
      { hooks: path, pushExpected: `${commit} ${destination} ${expected}`, code: 'publish_failed' });
  });
}

async function remoteTips(dir, ...branches) {
  const rows = await git(dir, ['ls-remote', '--refs', 'origin', ...branches.map(ref)], { code: 'github_failed' });
  return new Map(rows.trim().split('\n').map(line => line.split('\t').reverse()));
}

async function publish(dir, spec, req, path, saved) {
  requireThat(typeof req.title === 'string' && req.title.trim() && req.title.length <= 256 && !req.title.includes('\0')
    && (req.body === undefined || (typeof req.body === 'string' && req.body.length <= 65536 && !req.body.includes('\0')))
    && oid(req.expectedHead) && typeof req.reviewId === 'string' && /^[a-f0-9]{64}$/.test(req.reviewId), 'invalid_request');
  requireThat(req.branch === undefined || (main(spec.branch) && branchName(req.branch)), 'invalid_request');
  const branch = req.branch ?? saved?.branch ?? (main(spec.branch) ? null : spec.branch);
  requireThat(branch, 'branch_required');
  requireThat(!main(branch) && (!saved || saved.branch === branch), 'branch_conflict');
  const shot = await snapshot(dir, spec, saved);
  requireThat(shot.head === req.expectedHead && shot.reviewId === req.reviewId, 'stale_review');
  requireThat(shot.diff.length > 0, 'no_changes');

  const refs = await remoteTips(dir, target, branch);
  requireThat(refs.get(ref(target)) === shot.base, 'stale_review');
  const previous = refs.get(ref(branch)) ?? null;
  requireThat(saved ? previous === saved.commit || previous === saved.previous : previous === shot.sourceTip, 'branch_conflict');
  const existing = await findPR(spec, branch);
  requireThat(!existing || existing.state !== 'open' || (previous && existing.head.sha === previous), 'branch_conflict');

  let commit = saved?.reviewId === shot.reviewId ? saved.commit : null;
  if (!commit && previous && await revision(dir, `${previous}^{tree}`) === shot.tree) commit = previous;
  if (!commit) {
    // Publish the reviewed tree, not the mutable worktree, index, or unreviewed local history.
    const parents = ['-p', previous ?? shot.parent];
    if (previous && previous !== shot.parent && (await git(dir, ['merge-base', previous, shot.parent])).trim() !== shot.parent) {
      parents.push('-p', shot.parent);
    }
    commit = (await git(dir, ['commit-tree', shot.tree, ...parents, '--no-gpg-sign'],
      { input: req.title, identity: true })).trim();
    requireThat(oid(commit), 'git_failed');
  }
  requireThat((await git(dir, ['merge-base', shot.base, commit])).trim() === shot.parent, 'stale_review');
  await checkedRepo(dir, spec);
  requireThat(await revision(dir, 'HEAD') === shot.head, 'stale_review');
  const data = { repo: spec.repo, base: spec.base, source: spec.branch, sourceTip: shot.sourceTip,
    branch, reviewId: shot.reviewId, commit, previous };
  if (commit !== previous) {
    await savePublication(path, data); // Keep a recoverable intent if the push response is lost.
    await push(dir, branch, commit, previous);
  }
  await savePublication(path, { ...data, previous: commit });
  const pr = await findPR(spec, branch);
  if (pr && (pr.state === 'open' || pr.head.sha === commit)) {
    requireThat(pr.head.sha === commit, 'stale_pr');
    return prResult(pr, spec);
  }
  // Creation takes a branch name, not a SHA. Verify just before it and verify the returned PR.
  const tips = await remoteTips(dir, target, branch);
  requireThat(tips.get(ref(target)) === shot.base, 'stale_review');
  requireThat(tips.get(ref(branch)) === commit, 'stale_pr');
  const created = await gh('POST', pulls(spec), { title: req.title, body: req.body ?? '', head: branch, base: target, maintainer_can_modify: false });
  requireThat(matchesPR(created, spec, branch), 'wrong_pr');
  requireThat(created.head.sha === commit, 'stale_pr');
  return prResult(created, spec);
}

export async function github(dir, req, task) {
  try {
    if (task?.finished && ['diff', 'pr', 'merge'].includes(req?.action)) throw new GitWorkerError('finished');
    const spec = source(task);
    requireThat(['diff', 'pr', 'prStatus', 'merge'].includes(req?.action), 'invalid_request');
    dir = await realpath(dir).catch(() => { throw new GitWorkerError('wrong_checkout'); });
    await checkedRepo(dir, spec);
    const path = join(dir, '.git', 'pi-worker-publication.json');
    const saved = await readPublication(path, spec);
    if (req.action === 'diff') {
      // Refresh only main. Do not adopt an upstream advance of the working feature.
      await git(dir, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--no-write-fetch-head',
        '--refmap=', 'origin', `${ref(target)}:refs/remotes/origin/${target}`], { code: 'github_failed' });
      const { diff, head, reviewId } = await snapshot(dir, spec, saved);
      return { diff, head, reviewId };
    }
    if (req.action === 'pr') return await publish(dir, spec, req, path, saved);
    const branch = saved?.branch ?? (main(spec.branch) ? null : spec.branch);
    if (req.action === 'prStatus') {
      const pr = await findPR(spec, branch);
      return pr ? prResult(pr, spec) : { state: 'none' };
    }
    requireThat(Number.isSafeInteger(req.number) && req.number > 0 && oid(req.expectedHead), 'invalid_request');
    requireThat(branch && !main(branch), 'wrong_pr');
    const endpoint = `${pulls(spec)}/${req.number}`;
    const pr = await gh('GET', endpoint);
    requireThat(pr?.number === req.number && matchesPR(pr, spec, branch), 'wrong_pr');
    const result = prResult(pr, spec);
    requireThat(result.head === req.expectedHead && result.state === 'open', 'stale_pr');
    // GitHub enforces the expected head and branch rules on the merge itself.
    const merged = await gh('PUT', `${endpoint}/merge`, { sha: req.expectedHead }, 'merge_failed');
    requireThat(merged?.merged === true, 'merge_failed');
    // The caller still holds this task's lock. Cleanup cannot undo a merge.
    if (task.id) await finishTask(dirname(dir), task.id).catch(() => {});
    return { ...result, state: 'merged' };
  } catch (error) {
    if (error instanceof GitWorkerError) throw error;
    throw new GitWorkerError('git_failed');
  }
}
