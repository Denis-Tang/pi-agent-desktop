import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs, { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertOwnerOnlyMode, fileSymlinkSkip, linkDirectory } from '../scripts/test-platform.mjs';
import {
  AUTO_DOWNLOAD_BYTES, DELIVER_TOOL_NAME, MAX_FILE_BYTES, MAX_ITEMS, MAX_LISTED_DELIVERIES,
  MIN_FREE_BYTES, OUTPUT_DIRS, createDelivery, discoverOutputs, listDeliveries, openDeliveryFile, resolveDeclared,
} from './deliver.mjs';

const source = { branch: 'feat/demo', head: 'a'.repeat(40), dirty: true };
const paths = items => items.map(item => item.path).sort();
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const env = Object.fromEntries(['PATH', 'SystemRoot', 'LANG'].filter(k => process.env[k]).map(k => [k, process.env[k]]));

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'pi-delivery-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  const taskId = randomUUID(), runKey = randomUUID();
  const task = join(home, '.pi-worker', 'tasks', taskId);
  const repo = join(task, 'repo'), run = join(task, 'runs', runKey);
  await mkdir(repo, { recursive: true });
  await mkdir(run, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, env: {
    ...env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  } });
  git('init', '-q');
  async function put(path, content = 'abc') {
    const file = join(repo, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
    return file;
  }
  const create = options => createDelivery(task, repo, { taskId, runKey, source, ...options });
  const rpc = (request, maxBuffer = 1024 ** 2) => execFileSync(process.execPath, [fileURLToPath(new URL('main.mjs', import.meta.url))],
    { input: JSON.stringify(request), env: { ...env, HOME: home, USERPROFILE: home }, timeout: 5000, maxBuffer });
  return { task, repo, run, taskId, runKey, git, put, create, rpc };
}

test('Git discovery handles staged, untracked, ignored outputs, mtime, types and exclusions', async t => {
  const { repo, put, git } = await fixture(t);
  await put('added image.PNG');
  git('add', '--', 'added image.PNG');
  await put('.gitignore', [...OUTPUT_DIRS, 'ignored'].join('\n'));
  for (const dir of OUTPUT_DIRS) await put(dir + '/preview.svg');
  for (const path of ['music.opus', 'scene.glb', 'film.webm', 'book.pdf', 'ignored/test.jpg', 'notes.txt',
    '.envbackup.png', 'nested/.env.local/file.png', 'dist/node_modules/no.jpg', '.venv/no.gif', '__pycache__/no.jpg',
    '.ssh/key.png', 'foo/credentials.json/a.png', '.aws/demo.png']) await put(path);
  await utimes(await put('old.png'), 1, 1);
  await utimes(await put('boundary.jpg'), 2, 2);
  await link(await put('hard.png'), join(repo, 'other.png'));
  await linkDirectory(join(repo, 'dist'), join(repo, 'linked'));
  const previous = process.env.GIT_DIR;
  process.env.GIT_DIR = 'nonexistent';
  t.after(() => { if (previous === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = previous; });
  const { items } = await discoverOutputs(repo, { since: 2000 });
  assert.deepEqual(paths(items), [...OUTPUT_DIRS.map(dir => dir + '/preview.svg'),
    'added image.PNG', 'music.opus', 'film.webm', 'scene.glb', 'book.pdf', 'boundary.jpg'].sort());
  assert.deepEqual([...new Set(items.map(item => item.type))].sort(), ['audio', 'document', 'image', 'model', 'video']);
  assert.ok(items.every(item => item.size === 3 && item.auto));
  for (const path of ['linked/preview.svg', 'hard.png', 'dist', '.git/config', 'dist/node_modules/no.jpg']) {
    await assert.rejects(resolveDeclared(repo, [{ path }]));
  }
});

test('file symlinks are never delivered', { skip: fileSymlinkSkip }, async t => {
  const { repo, put } = await fixture(t);
  await symlink(await put('target'), join(repo, 'link.png'), 'file');
  assert.deepEqual((await discoverOutputs(repo)).items, []);
  await assert.rejects(resolveDeclared(repo, [{ path: 'link.png' }]));
});

test('sparse files exercise both inclusive size thresholds and the 4 GiB budget', async t => {
  const { repo, put } = await fixture(t);
  for (const [path, size] of [['a.mp4', AUTO_DOWNLOAD_BYTES], ['b.mp4', AUTO_DOWNLOAD_BYTES + 1],
    ['c.mp4', MAX_FILE_BYTES], ['d.mp4', MAX_FILE_BYTES], ['e.mp4', MAX_FILE_BYTES + 1]]) {
    await truncate(await put(path, ''), size);
  }
  const { items, skipped } = await discoverOutputs(repo);
  assert.deepEqual(items.map(({ path, auto }) => [path, auto]), [['a.mp4', true], ['b.mp4', false], ['c.mp4', false]]);
  assert.deepEqual(skipped, [{ path: 'd.mp4', reason: 'limit' }, { path: 'e.mp4', reason: 'too-large' }]);
});

test('discovery caps items and preserves the overflow reason', async t => {
  const { repo, put } = await fixture(t);
  await Promise.all(Array.from({ length: MAX_ITEMS + 1 }, (_, i) => put(String(i).padStart(4, '0') + '.jpg')));
  const { items, skipped } = await discoverOutputs(repo);
  assert.equal(items.length, MAX_ITEMS);
  assert.deepEqual(skipped, [{ path: '0500.jpg', reason: 'limit' }]);
});

test('glTF follows safe local buffers and textures, even old ignored files, and rejects escapes', async t => {
  const { repo, put, create } = await fixture(t);
  await put('.gitignore', 'models/assets/');
  await utimes(await put('models/assets/mesh.bin'), 1, 1);
  await put('models/assets/my image.png');
  await put('../outside.bin');
  await put('.ssh/private.bin');
  await put('models/demo.gltf', JSON.stringify({
    buffers: [{ uri: './assets/mesh.bin' }, { uri: '../../outside.bin' }, { uri: '%2e%2e/%2e%2e/outside.bin' },
      { uri: '../.ssh/private.bin' }, { uri: 'data:application/octet-stream;base64,YWJj' }],
    images: [{ uri: 'assets/my%20image.png' }, { uri: 'https://example.invalid/image' }, { bufferView: 1 }],
  }));
  const expected = ['models/assets/mesh.bin', 'models/assets/my image.png', 'models/demo.gltf'];
  const declared = await resolveDeclared(repo, [{ path: 'models/demo.gltf' }, { path: 'models/assets/my image.png', title: 'Texture' }]);
  assert.deepEqual(paths(declared), expected);
  const discovered = await discoverOutputs(repo, { since: 2000 });
  assert.deepEqual(paths(discovered.items), expected);
  const { items } = await create({ declared, discovered });
  assert.deepEqual(paths(items), expected);
  assert.equal(items.find(item => item.path.endsWith('.png')).title, 'Texture');
});

test('a registered file replaced by a link before packaging or reading cannot escape', async t => {
  const { repo, put, task, create } = await fixture(t);
  const path = 'demo/index.html';
  await put(path);
  await put('kept.png');
  const declared = await resolveDeclared(repo, [{ path }, { path: 'kept.png' }]);
  await put('../outside/index.html');
  await rm(join(repo, 'demo'), { recursive: true });
  await linkDirectory(join(task, 'outside'), join(repo, 'demo'));
  const result = await create({ declared });
  assert.deepEqual(paths(result.items), ['kept.png']);
  assert.deepEqual(result.skipped, [{ path, reason: 'excluded' }]);
  const root = join(task, 'deliveries', result.id, 'files');
  await put('../outside/kept.png');
  await rm(root, { recursive: true });
  await linkDirectory(join(task, 'outside'), root);
  await assert.rejects(openDeliveryFile(task, result.id, 'kept.png', 0));
});

test('a changed glTF keeps its unchanged buffers and textures so every delivery previews on its own', async t => {
  const { repo, put, create } = await fixture(t);
  await put('scene/mesh.bin', 'mesh');
  await put('scene/wood.png', 'wood');
  const gltf = (color) => JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri: 'mesh.bin' }], images: [{ uri: 'wood.png' }], extras: { color } });
  await put('scene/map.gltf', gltf('red'));
  const declared = () => resolveDeclared(repo, [{ path: 'scene/map.gltf' }]);
  const first = await create({ declared: await declared() });
  assert.deepEqual(paths(first.items), ['scene/map.gltf', 'scene/mesh.bin', 'scene/wood.png']);
  await put('scene/map.gltf', gltf('blue'));
  await put('notes/unchanged.png', 'same');
  const second = await create({ declared: await declared() });
  assert.deepEqual(paths(second.items), ['scene/map.gltf', 'scene/mesh.bin', 'scene/wood.png']);
});

test('immutable copies, declaration precedence, schema, dedupe and offset reads', async t => {
  const { repo, put, create, task, taskId, runKey } = await fixture(t);
  const path = 'dir/map.png', file = await put(path);
  const declared = await resolveDeclared(repo, [{ path, title: '地图' }]);
  const options = { declared, title: '版本', discovered: await discoverOutputs(repo) };
  const first = await create(options);
  const dir = join(task, 'deliveries', first.id);
  const manifest = join(dir, 'manifest.json');
  assert.deepEqual(first, { version: 1, id: first.id, taskId, runKey, createdAt: first.createdAt, title: '版本', source,
    items: [{ path, title: '地图', type: 'image', size: 3, sha256: hash('abc'), origin: 'declared', auto: true }], skipped: [] });
  assert.equal(new Date(first.createdAt).toISOString(), first.createdAt);
  assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')), first);
  await assertOwnerOnlyMode(manifest);
  await assertOwnerOnlyMode(join(dir, 'files', path));
  if (process.platform !== 'win32') assert.equal((await stat(join(dir, 'files', 'dir'))).mode & 0o777, 0o700);
  assert.equal(await create(options), undefined);
  assert.deepEqual(await readdir(join(task, 'deliveries')), [first.id]);
  await writeFile(file, 'changed');
  const second = await create(options);
  assert.equal(second.items[0].sha256, hash('changed'));
  assert.equal(second.items[0].size, 7);
  for (const offset of [0, 1, 3]) {
    const opened = await openDeliveryFile(task, first.id, path, offset);
    assert.equal(opened.size, 3);
    assert.equal(opened.sha256, hash('abc'));
    assert.deepEqual(await buffer(opened.stream), Buffer.from('abc').subarray(offset));
  }
  await writeFile(join(dir, 'files', 'hidden'), 'no');
  for (const [name, offset] of [['hidden', 0], ['../manifest.json', 0], [path, 4], [path, -1], [path, 0.1]]) {
    await assert.rejects(openDeliveryFile(task, first.id, name, offset));
  }
  await link(join(dir, 'files', path), join(dir, 'alias'));
  await assert.rejects(openDeliveryFile(task, first.id, path, 0));
});

test('insufficient free space prevents publication', async t => {
  const { repo, put, task, create } = await fixture(t);
  await put('map.png');
  const discovered = await discoverOutputs(repo);
  const mock = t.mock.method(fs, 'statfs', async () => ({ bavail: MIN_FREE_BYTES, bsize: 1 }));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(create({ discovered }));
  assert.deepEqual(await listDeliveries(task), []);
});

test('newest valid manifests win, malformed and mismatched entries do not count toward the cap', async t => {
  const { repo, put, task, create } = await fixture(t);
  await put('map.png');
  const first = await create({ discovered: await discoverOutputs(repo) });
  const ids = [];
  for (let i = 0; i < MAX_LISTED_DELIVERIES + 2; i++) {
    const id = randomUUID(), dir = join(task, 'deliveries', id);
    await mkdir(dir);
    const createdAt = new Date(Date.parse(first.createdAt) + i + 1).toISOString();
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ ...first, id, createdAt }));
    ids.unshift(id);
  }
  for (const value of ['{', JSON.stringify(first), { items: [{ path: '../file' }] }, { taskId: randomUUID() }]) {
    const id = randomUUID(), dir = join(task, 'deliveries', id);
    await mkdir(dir);
    await writeFile(join(dir, 'manifest.json'), typeof value === 'string' ? value : JSON.stringify({ ...first, id, ...value }));
  }
  assert.deepEqual((await listDeliveries(task)).map(m => m.id), ids.slice(0, MAX_LISTED_DELIVERIES));
});

test('main lists snapshots and sends one header with exactly the remaining raw bytes or a static error line', async t => {
  const { taskId: id, task, runKey, run, repo, put, create, rpc } = await fixture(t);
  const bytes = Buffer.from([0, 255, 10, 13, 128, 0]);
  const path = 'movie.mov';
  await put(path, bytes);
  const manifest = await create({ discovered: await discoverOutputs(repo) });
  assert.deepEqual(JSON.parse(rpc({ action: 'deliveries', id })), { deliveries: [manifest] });
  await writeFile(join(task, 'task.json'), JSON.stringify({ id, repo: 'owner/repo', run: { key: runKey } }));
  await writeFile(join(run, 'progress.json'), '{"state":"completed"}');
  assert.deepEqual(JSON.parse(rpc({ action: 'finish', id, force: true })), { id, finished: true });
  assert.deepEqual(JSON.parse(rpc({ action: 'deliveries', id })), { deliveries: [manifest] });
  assert.ok(JSON.parse(rpc({ action: 'deliveries', id: '../invalid' })).error);
  const req = { action: 'deliveryRead', id, deliveryId: manifest.id, path, offset: 2 };
  const header = JSON.stringify({ ok: true, size: bytes.length, sha256: hash(bytes) });
  assert.deepEqual(rpc(req), Buffer.concat([Buffer.from(header + '\n'), bytes.subarray(2)]));
  for (const bad of [{ id: [] }, { deliveryId: '..' }, { path: '../private' }, { path: 'private' },
    { offset: -1 }, { offset: 7 }, { offset: '2' }, { offset: Number.MAX_SAFE_INTEGER + 1 }]) {
    const frame = rpc({ ...req, ...bad }).toString();
    assert.match(frame, /^\{"error":"[^"\n]+"\}\n$/);
    assert.doesNotMatch(frame, /private|movie|Error:|ENOENT/);
  }
});

test('deliver_outputs validates every entry, appends registrations and rejects links and sensitive paths', async t => {
  const { repo, run, put } = await fixture(t);
  const { createDeliverTool } = await import('./run.mjs');
  const tool = createDeliverTool(repo, run);
  assert.equal(tool.name, DELIVER_TOOL_NAME);
  await put('demo/index.html');
  await put('preview.png');
  await put('../outside');
  await put('.env.local');
  await linkDirectory(join(repo, 'demo'), join(repo, 'alias'));
  for (const path of ['../outside', '.env.local', 'alias/index.html', '.git/config', 'missing']) {
    await assert.rejects(tool.execute('id', { items: [{ path }] }));
  }
  await assert.rejects(tool.execute('id', { items: Array(101).fill({ path: 'preview.png' }) }));
  const result = await tool.execute('id', { title: 'Demo', items: [{ path: 'demo/index.html', title: 'Open' }] });
  assert.match(result.content[0].text, /registered|已登记/i);
  await tool.execute('id', { items: [{ path: 'preview.png' }] });
  const saved = JSON.parse(await readFile(join(run, 'declared.json'), 'utf8'));
  assert.equal(saved.title, 'Demo');
  assert.deepEqual(paths(saved.items), ['demo/index.html', 'preview.png']);
  assert.equal(saved.items[0].title, 'Open');
});

for (const path of ['image.png', 'model.gltf']) test('a same-size swap after lstat is never read: ' + path, async t => {
  const { repo, put, create } = await fixture(t);
  const replacement = JSON.stringify({ buffers: [{ uri: 'wrong.bin' }] });
  const file = await put(path, ' '.repeat(replacement.length));
  await put('wrong.bin');
  const real = fs.realpath;
  let checks = 0;
  const mock = t.mock.method(fs, 'realpath', async name => {
    const result = await real(name);
    if (name === repo && ++checks === (path.endsWith('.png') ? 2 : 1)) {
      await fs.rename(file, file + '.old');
      await put(path, replacement);
    }
    return result;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  if (path.endsWith('.png')) await assert.rejects(create({ declared: [{ path }] }), /changed/);
  else assert.deepEqual(paths(await resolveDeclared(repo, [{ path }])), [path]);
});

for (const change of ['buffer', 'none']) test('glTF group dedupe: ' + change, async t => {
  const { put, create } = await fixture(t);
  const declared = [{ path: 'x.gltf' }];
  await put('x.gltf', JSON.stringify({ buffers: [{ uri: 'x.bin' }], images: [{ uri: 'x.png' }] }));
  await put('x.bin');
  await put('x.png');
  await put('other.png');
  const mixed = { declared: [...declared, { path: 'other.png' }] };
  await create(mixed);
  if (change === 'buffer') {
    await put('x.bin', 'new');
    assert.deepEqual(paths((await create(mixed)).items), ['x.bin', 'x.gltf', 'x.png']);
  }
  for (let i = 0; i < 2; i++) assert.ok(!await create({ declared }), 'unchanged group was re-delivered');
});

test('large glTF bypasses companion discovery and still packages', async t => {
  const { put, create } = await fixture(t);
  await put('x.bin');
  await put('x.gltf', JSON.stringify({ buffers: [{ uri: 'x.bin' }] }).padEnd(64 * 1024 ** 2 + 1));
  assert.deepEqual(paths((await create({ declared: [{ path: 'x.gltf' }] })).items), ['x.gltf']);
});

test('a companion parser RangeError does not lose the delivery', async t => {
  const { put, create } = await fixture(t);
  await put('x.gltf', '{"asset":{}}');
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', value => {
    if (value === '{"asset":{}}') throw new RangeError();
    return parse(value);
  });
  assert.deepEqual(paths((await create({ declared: [{ path: 'x.gltf' }] })).items), ['x.gltf']);
});

test('skip-only discovery publishes an empty snapshot', async t => {
  const { repo, put, create, task } = await fixture(t);
  await truncate(await put('big.mov', ''), MAX_FILE_BYTES + 1);
  const manifest = await create({ discovered: await discoverOutputs(repo) });
  assert.deepEqual(manifest?.skipped, [{ path: 'big.mov', reason: 'too-large' }]);
  assert.deepEqual(manifest.items, []);
  assert.deepEqual(await listDeliveries(task), [manifest]);
});

test('skipped overflow is counted and validated on read', async t => {
  const { put, create, task } = await fixture(t);
  await put('x.png');
  const skipped = Array.from({ length: 517 }, (_, i) => ({ path: i + '.mov', reason: 'limit' }));
  const m = await create({ declared: [{ path: 'x.png' }], discovered: { skipped } });
  assert.equal(m.skipped.length, 500);
  assert.equal(m.skippedMore, 17);
  for (const patch of [{ skippedMore: -1 }, { skipped }]) {
    await writeFile(join(task, 'deliveries', m.id, 'manifest.json'), JSON.stringify({ ...m, ...patch }));
    assert.equal((await listDeliveries(task)).length, 0);
  }
});

test('50 large manifests page below 3 MiB with stable ordering for tied dates', async t => {
  const { task, taskId, rpc, runKey } = await fixture(t);
  const items = Array.from({ length: 500 }, (_, i) => ({
    path: 'renders/森林场景第三版/production/lighting/scene-007/camera-main/frames/2026-12-18/preview-full-resolution-' + i + '.png',
    type: 'image', size: 100, auto: true, sha256: hash('abc'), origin: 'auto',
  }));
  const ids = [];
  for (let i = 0; i < 50; i++) {
    const id = randomUUID(), dir = join(task, 'deliveries', id);
    ids.push(id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ version: 1, id, taskId, runKey, source,
      createdAt: '2026-12-18T00:00:00Z', items, skipped: [] }));
  }
  let cursor;
  const seen = [];
  do {
    const bytes = rpc({ action: 'deliveries', id: taskId, cursor }, 16 * 1024 ** 2);
    assert.ok(bytes.length < 3 * 1024 ** 2, 'oversized control response');
    const page = JSON.parse(bytes);
    assert.ok(page.deliveries.length && seen.length < 50);
    seen.push(...page.deliveries.map(m => m.id));
    cursor = page.next;
  } while (cursor);
  assert.deepEqual(seen.sort(), ids.sort());
});

test('source follows actual checkout and detached HEAD', async t => {
  const { repo, git } = await fixture(t);
  // Point the fixture's initial symbolic HEAD at an empty tree, as in tasks.test.mjs.
  const head = git('write-tree').toString().trim();
  const ref = git('symbolic-ref', 'HEAD').toString().trim();
  await writeFile(join(repo, '.git', ref), head + '\n');
  const current = git('symbolic-ref', '--short', 'HEAD').toString().trim();
  const read = async () => (await discoverOutputs(repo, { branch: 'stale' })).source;
  assert.deepEqual(await read(), { branch: current, head, dirty: false });
  await writeFile(join(repo, '.git', 'HEAD'), head + '\n');
  assert.deepEqual(await read(), { branch: 'HEAD', head, dirty: false });
});
