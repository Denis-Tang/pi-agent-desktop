// Delivery snapshots: the outputs of a Worker turn, copied into an immutable
// per-task folder so the desktop can download and verify them. Design and
// contract: docs/agents/cloud-workspaces.md (P1). This file is the single source
// of the delivery rules; lib/cloud-delivery.ts mirrors the constants and a
// contract test keeps them equal.

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rm, statfs } from 'node:fs/promises';
import { basename, dirname, join, posix } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { readTaskFile, writeTaskFile } from './tasks.mjs';

export const DELIVERY_MANIFEST_VERSION = 1;
export const MIB = 1024 * 1024;
/** Files above this are listed as skipped ("too-large"). */
export const MAX_FILE_BYTES = 2048 * MIB;
/** Files up to this size download automatically; larger ones wait for the user. */
export const AUTO_DOWNLOAD_BYTES = 200 * MIB;
export const MAX_ITEMS = 500;
export const MAX_TOTAL_BYTES = 4096 * MIB;
/** Free space that must remain on the server after copying a snapshot. */
export const MIN_FREE_BYTES = 1024 * MIB;
/** Deliveries returned by the `deliveries` RPC, newest first. */
export const MAX_LISTED_DELIVERIES = 50;

/** Preview types by lowercase extension. Anything else is `other` and only delivered when declared. */
export const DELIVERY_TYPES = Object.freeze({
  image: Object.freeze(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg']),
  audio: Object.freeze(['mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'aac', 'opus']),
  video: Object.freeze(['mp4', 'webm', 'mov', 'm4v']),
  model: Object.freeze(['glb', 'gltf']),
  document: Object.freeze(['pdf']),
});

/** Ignored-but-wanted build output folders scanned by auto-discovery. */
export const OUTPUT_DIRS = Object.freeze(['dist', 'build', 'out', 'output', 'outputs', 'renders', 'exports', 'public/generated']);

/** Path segments never delivered. Credential files use the same rule as run.mjs. */
export const EXCLUDED_SEGMENTS = Object.freeze(['.git', 'node_modules', '.venv', '__pycache__']);

export const SKIP_REASONS = Object.freeze(['too-large', 'excluded', 'limit', 'unsupported']);

export const DELIVER_TOOL_NAME = 'deliver_outputs';

export function deliveryType(path) {
  const dot = path.lastIndexOf('.');
  const ext = dot < 0 ? '' : path.slice(dot + 1).toLowerCase();
  for (const [type, exts] of Object.entries(DELIVERY_TYPES)) if (exts.includes(ext)) return type;
  return 'other';
}

/**
 * Normalized relative POSIX path inside a repository, or undefined.
 * No absolute paths, drive letters, backslashes, `..`/`.` segments, empty
 * segments or control characters.
 */
export function relativeDeliveryPath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024) return undefined;
  if (/[\\\p{Cc}]/u.test(value) || value.startsWith('/') || /^[a-z]:/i.test(value)) return undefined;
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return undefined;
  return value;
}

export const credentialPath = /(?:^|[\\/\s=:\x22\x27])(?:auth\.json|hosts\.yml|credentials(?:\.json)?|\.git-credentials|\.netrc|\.npmrc|\.ssh|\.aws|\.gnupg|\.env(?:\.[\w.-]+)?)(?=$|[\\/\s:;|&\x22\x27])/i;
export const isUuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const exec = promisify(execFile);

async function git(repo, args, signal) {
  // Don't inherit a caller's index, worktree, helpers or provider environment.
  const env = Object.fromEntries(['PATH', 'SystemRoot', 'LANG'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
  const { stdout } = await exec('git', ['-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', ...args], { cwd: repo, signal, windowsHide: true, timeout: 60000,
    maxBuffer: 8 * MIB, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0' } });
  return stdout;
}

function allowed(path) {
  return relativeDeliveryPath(path) && !path.startsWith('~') && !credentialPath.test(path)
    && !path.split('/').some(part => EXCLUDED_SEGMENTS.includes(part.toLowerCase()) || /^\.env/i.test(part));
}

// A link to a different file *inside* the checkout is also forbidden. Check
// every component, including junctions, before reading JSON, copying or serving.
async function ordinaryFile(root, path) {
  if (!allowed(path)) return;
  let file = root;
  for (const part of path.split('/')) {
    if (!(await lstat(file)).isDirectory()) return;
    file = join(file, part);
  }
  const stat = await lstat(file);
  if (stat.isFile() && stat.nlink === 1 && await realpath(file) === join(await realpath(root), path)) return stat;
}

// Never reopen a checked path for its contents. A parent or the file itself
// may have been replaced between the path walk and open.
async function checkedHandle(root, path, stat) {
  const handle = await open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const actual = await handle.stat();
    if (actual.dev !== stat.dev || actual.ino !== stat.ino || actual.nlink !== stat.nlink || actual.size !== stat.size) {
      throw new Error('Output changed during packaging.');
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function companions(repo, path, stat) {
  if (stat.size > 64 * MIB) return [];
  const handle = await checkedHandle(repo, path, stat);
  let json;
  try { json = JSON.parse(await handle.readFile('utf8')); }
  finally { await handle.close(); }
  const paths = [];
  for (const group of [json?.buffers, json?.images]) {
    if (!Array.isArray(group)) continue;
    for (const entry of group) {
      if (typeof entry?.uri !== 'string' || /^data:/i.test(entry.uri)) continue;
      let uri;
      try { uri = decodeURIComponent(entry.uri.split(/[?#]/, 1)[0]); }
      catch { continue; }
      if (!uri || /^(?:[a-z][\w+.-]*:|\/)/i.test(uri) || uri.includes('\\')) continue;
      const companion = posix.join(posix.dirname(path), uri);
      if (allowed(companion)) paths.push(companion);
    }
  }
  return paths;
}

// Registration rejects unsafe explicit entries. Discovery and final packaging
// can skip missing or replaced files without losing the rest of a turn.
async function collect(repo, entries, { since, signal, strict = false } = {}) {
  const items = new Map(), skipped = [], groups = [];
  let total = 0;
  async function add(entry, companion = false) {
    signal?.throwIfAborted();
    const { path, title, origin } = entry ?? {};
    const required = strict && !companion;
    if (required && title !== undefined && typeof title !== 'string') throw new Error('Invalid output title.');
    // A glTF companion can also be named explicitly later in the same turn.
    if (items.has(path)) {
      if (title !== undefined) items.get(path).title = title;
      return;
    }
    const stat = await ordinaryFile(repo, path).catch(error => {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    });
    if (!stat) {
      if (required) throw new Error('Use an ordinary, non-credential file inside the task checkout.');
      if (relativeDeliveryPath(path)) skipped.push({ path, reason: 'excluded' });
      return;
    }
    if (!companion && stat.mtimeMs < since) return;
    const { size } = stat;
    const reason = size > MAX_FILE_BYTES ? 'too-large'
      : items.size >= MAX_ITEMS || total + size > MAX_TOTAL_BYTES ? 'limit' : undefined;
    if (!strict && reason) {
      skipped.push({ path, reason });
      return;
    }
    total += size;
    items.set(path, { path, type: deliveryType(path), size, auto: size <= AUTO_DOWNLOAD_BYTES,
      ...(origin && { origin }), ...(title !== undefined && { title }) });
    if (!companion && !reason && /\.gltf$/i.test(path)) {
      // Invalid or unparseable JSON must not prevent delivery of the model.
      const parts = await companions(repo, path, stat).catch(() => []);
      groups.push([path, ...parts]);
      for (const part of parts) await add({ path: part, origin }, true);
    }
  }
  for (const entry of entries) await add(entry);
  return { items: [...items.values()], skipped, total, groups };
}

export async function discoverOutputs(repo, { since, signal } = {}) {
  if (!(await lstat(repo)).isDirectory() || !(await lstat(join(repo, '.git'))).isDirectory()) {
    throw new Error('Invalid checkout.');
  }
  const status = await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], signal);
  const ignored = await git(repo, ['ls-files', '-o', '-i', '--exclude-standard', '-z', '--', ...OUTPUT_DIRS], signal);
  const paths = ignored.split('\0');
  const records = status.split('\0');
  for (let i = 0; i < records.length; i++) {
    const code = records[i].slice(0, 2);
    if (code && code[1] !== 'D' && code !== 'D ') paths.push(records[i].slice(3));
    if (/[RC]/.test(code)) i++; // -z gives the destination first, then the old path.
  }
  const entries = paths.filter(path => relativeDeliveryPath(path) && deliveryType(path) !== 'other').map(path => ({ path }));
  const { items, skipped } = await collect(repo, entries, { since, signal });
  const head = await git(repo, ['rev-parse', '--verify', '-q', 'HEAD'], signal).catch(error => {
    if (error.code !== 1) throw error;
  });
  if (!head) return { items, skipped }; // Unborn checkout.
  const branch = await git(repo, ['symbolic-ref', '--short', '-q', 'HEAD'], signal).catch(error => {
    if (error.code === 1) return 'HEAD';
    throw error;
  });
  return { items, skipped, source: { branch: branch.trim(), head: head.trim(), dirty: !!status } };
}

export async function resolveDeclared(repo, items) {
  if (!Array.isArray(items) || !items.length || items.length > 100) throw new Error('Invalid output list.');
  return (await collect(repo, items, { strict: true })).items;
}

function validManifest(m, taskId, id) {
  const title = value => value === undefined || typeof value === 'string';
  const seen = new Set();
  let total = 0;
  return m?.version === DELIVERY_MANIFEST_VERSION && m.id === id && m.taskId === taskId && isUuid(m.runKey)
    && typeof m.createdAt === 'string' && Number.isFinite(Date.parse(m.createdAt)) && title(m.title)
    && typeof m.source?.branch === 'string' && m.source.branch && typeof m.source.head === 'string'
    && /^[a-f0-9]{40}$/.test(m.source.head) && typeof m.source.dirty === 'boolean'
    && Array.isArray(m.items) && m.items.length <= MAX_ITEMS && m.items.every(item => {
      if (!allowed(item?.path) || seen.has(item.path)) return false;
      seen.add(item.path);
      total += item.size;
      return item.type === deliveryType(item.path) && Number.isSafeInteger(item.size) && item.size >= 0
        && item.size <= MAX_FILE_BYTES && total <= MAX_TOTAL_BYTES && item.auto === (item.size <= AUTO_DOWNLOAD_BYTES)
        && typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256)
        && ['declared', 'auto'].includes(item.origin) && title(item.title);
    }) && Array.isArray(m.skipped) && m.skipped.length <= MAX_ITEMS
    && (m.skippedMore === undefined || Number.isSafeInteger(m.skippedMore) && m.skippedMore >= 0)
    && m.skipped.every(s => relativeDeliveryPath(s?.path) && SKIP_REASONS.includes(s.reason));
}

async function directory(path) {
  if (!(await lstat(path)).isDirectory()) throw new Error('Invalid delivery directory.');
  return path;
}

async function readManifest(taskDir, id) {
  const dir = await directory(join(taskDir, 'deliveries', id));
  const manifest = readTaskFile(join(dir, 'manifest.json'));
  if (validManifest(manifest, basename(taskDir), id)) return manifest;
}

export async function listDeliveries(taskDir) {
  await directory(taskDir);
  const root = join(taskDir, 'deliveries');
  const manifests = [];
  let names;
  try { names = await readdir(await directory(root)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  for (const id of names) {
    if (!isUuid(id)) continue;
    try {
      const manifest = await readManifest(taskDir, id);
      if (manifest) manifests.push(manifest);
    } catch { /* Unreadable or malformed entries do not hide older deliveries. */ }
  }
  return manifests.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id)).slice(0, MAX_LISTED_DELIVERIES);
}

export async function deliveryPage(taskDir, cursor) {
  const all = await listDeliveries(taskDir);
  const start = cursor === undefined ? 0 : all.findIndex(m => m.id === cursor) + 1;
  if (cursor !== undefined && !start) throw new Error('Invalid delivery cursor.');
  const deliveries = [];
  let bytes = 80; // JSON envelope, including the optional UUID cursor.
  for (const manifest of all.slice(start)) {
    bytes += Buffer.byteLength(JSON.stringify(manifest)) + 1;
    if (bytes >= 3 * MIB) {
      if (!deliveries.length) throw new Error('Delivery manifest too large.');
      return { deliveries, next: deliveries.at(-1).id };
    }
    deliveries.push(manifest);
  }
  return { deliveries };
}

export async function createDelivery(taskDir, repo, { taskId, runKey, title, declared = [], discovered, source, signal } = {}) {
  if (!isUuid(taskId) || basename(taskDir) !== taskId || !isUuid(runKey)) throw new Error('Invalid delivery ID.');
  const entries = [...declared.map(item => ({ ...item, origin: 'declared' })),
    ...(discovered?.items ?? []).map(item => ({ ...item, origin: 'auto' }))];
  const { items: candidates, skipped, total, groups } = await collect(repo, entries, { signal });
  const known = new Set([...candidates, ...skipped].map(item => item.path));
  for (const skip of discovered?.skipped ?? []) if (!known.has(skip.path)) skipped.push(skip);
  if (!candidates.length && !skipped.length) return;
  const [previous] = await listDeliveries(taskDir);
  const hashes = new Map(previous?.items.map(item => [item.path, item.sha256]));
  const root = join(taskDir, 'deliveries');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const { bavail, bsize } = await statfs(root);
  if (bavail * bsize < total + MIN_FREE_BYTES) throw new Error('Insufficient space for outputs.');
  const id = randomUUID(), dir = join(root, id);
  await mkdir(dir, { mode: 0o700 });
  let published = false;
  try {
    const changed = new Set();
    for (const item of candidates) {
      signal?.throwIfAborted();
      const file = join(dir, 'files', item.path);
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const stat = await ordinaryFile(repo, item.path);
      if (stat?.size !== item.size) throw new Error('Output changed during packaging.');
      const handle = await checkedHandle(repo, item.path, stat);
      const hash = createHash('sha256');
      await pipeline(handle.createReadStream(), async function* (chunks) {
        for await (const chunk of chunks) {
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
      if ((await lstat(file)).size !== item.size) throw new Error('Output changed during packaging.');
      item.sha256 = hash.digest('hex');
      if (hashes.get(item.path) !== item.sha256) changed.add(item.path);
    }
    // Decide from the original differences, before expanding shared companions.
    const keep = new Set(changed);
    for (const group of groups) if (group.some(path => changed.has(path))) {
      for (const path of group) keep.add(path);
    }
    const items = candidates.filter(item => keep.has(item.path));
    if (!items.length && !skipped.length) return;
    for (const item of candidates) if (!keep.has(item.path)) await rm(join(dir, 'files', item.path));
    const manifest = { version: DELIVERY_MANIFEST_VERSION, id, taskId, runKey, createdAt: new Date().toISOString(),
      ...(title !== undefined && { title }), source, items, skipped: skipped.slice(0, MAX_ITEMS),
      ...(skipped.length > MAX_ITEMS && { skippedMore: skipped.length - MAX_ITEMS }) };
    if (!validManifest(manifest, taskId, id)) throw new Error('Invalid delivery manifest.');
    signal?.throwIfAborted();
    // Readers see only the atomic manifest rename, never a partial snapshot.
    writeTaskFile(join(dir, 'manifest.json'), manifest);
    published = true;
    return manifest;
  } finally {
    if (!published) await rm(dir, { recursive: true, force: true });
  }
}

export async function openDeliveryFile(taskDir, deliveryId, path, offset) {
  const invalid = new Error('Invalid delivery file.');
  if (!isUuid(basename(taskDir)) || !isUuid(deliveryId) || !allowed(path)
    || !Number.isSafeInteger(offset) || offset < 0) throw invalid;
  await directory(taskDir);
  await directory(join(taskDir, 'deliveries'));
  const manifest = await readManifest(taskDir, deliveryId);
  const item = manifest?.items.find(entry => entry.path === path);
  if (!item || offset > item.size) throw invalid;
  const root = join(taskDir, 'deliveries', deliveryId, 'files');
  const stat = await ordinaryFile(root, path);
  if (stat?.size !== item.size) throw invalid;
  const handle = await checkedHandle(root, path, stat);
  try {
    return { size: item.size, sha256: item.sha256, stream: handle.createReadStream({ start: offset }) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
