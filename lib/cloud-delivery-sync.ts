import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, unlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { finished } from "node:stream/promises";
import { writePrivateFileAtomicSync } from "./atomic-file.ts";
import {
  cloudRoot, deliveryDir, isUuid, MAX_LISTED_DELIVERIES, parseManifest, relativeDeliveryPath, sessionDir, transfersDir,
  type DeliveriesResponse, type DeliveryItem, type DeliveryManifest, type DeliveryView, type LocalItemState,
} from "./cloud-delivery.ts";
import type { readServers } from "./cloud-servers";
import { workerReadStream, workerSSH } from "./worker-ssh.ts";

type Deps = Partial<{ readServers: typeof readServers; workerSSH: typeof workerSSH; workerReadStream: typeof workerReadStream }>;
type Session = { sync?: Promise<void>; pending: number; offline: boolean; workerOutdated?: boolean; lastSyncedAt?: string };
type Registry = { sessions: Map<string, Session>; servers: Map<string, Promise<void>> };
declare global {
  var __piCloudDeliverySync: Registry | undefined;
}
const registry: Registry = globalThis.__piCloudDeliverySync ??= { sessions: new Map(), servers: new Map() };

function session(serverId: string, taskId: string) {
  const key = sessionDir(serverId, taskId);
  let row = registry.sessions.get(key);
  if (!row) registry.sessions.set(key, row = { pending: 0, offline: false });
  return row;
}

// Serialize writes (including manual requests) per server. Listing metadata
// stays outside the queue, so another session can still contact the Worker.
function enqueue(serverId: string, row: Session, work: () => Promise<void>) {
  row.pending++;
  const previous = registry.servers.get(serverId) ?? Promise.resolve();
  const next = previous.then(work, work).finally(() => {
    row.pending--;
    if (registry.servers.get(serverId) === next) registry.servers.delete(serverId);
  });
  registry.servers.set(serverId, next);
  return next;
}

export async function enabledServer(serverId: string, lookup?: typeof readServers) {
  const read = lookup ?? (await import("./cloud-servers.ts")).readServers;
  return (await read()).servers.find(s => s.id === serverId && s.enabled);
}

async function info(file: string) {
  try { return await lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

// Walk before creating: recursive mkdir through a planted junction could
// already have written outside the delivery by the time realpath runs.
async function directory(dir: string, create = false) {
  let base = cloudRoot();
  const parts = relative(base, dir).split(sep);
  for (const part of ["", ...parts]) {
    base = join(base, part);
    const st = await info(base);
    if (!st && create) await mkdir(base, { recursive: true, mode: 0o700 });
    else if (!st?.isDirectory()) throw Error("Invalid delivery directory");
  }
  return dir;
}

async function regular(file: string) {
  const st = await info(file);
  if (st && (!st.isFile() || st.nlink !== 1)) throw Error("Invalid delivery file");
  return st;
}

async function json(file: string) {
  if (await regular(file)) return JSON.parse(await readFile(file, "utf8"));
}

function initial(manifest: DeliveryManifest, states?: DeliveryView["items"]): DeliveryView {
  const items: DeliveryView["items"] = Object.create(null);
  for (const { path, auto } of manifest.items) {
    const local = states?.[path];
    if (local?.state === "saved") items[path] = { state: "saved" };
    else if (local?.state === "failed") items[path] = failed;
    else if (local?.state === "downloading") items[path] = { state: "downloading", received: local.received };
    else items[path] = { state: auto ? "remote" : "manual" };
  }
  return { manifest, items };
}

const failed: LocalItemState = { state: "failed", error: "File download failed" };

async function load(serverId: string, taskId: string, id: string) {
  const dir = await directory(deliveryDir(serverId, taskId, id));
  const manifest = parseManifest(await json(join(dir, "manifest.json")));
  if (!manifest || manifest.id !== id || manifest.taskId !== taskId) return;
  const state = await json(join(dir, "state.json"));
  return { view: initial(manifest, state?.items), lastSyncedAt: state?.lastSyncedAt };
}

function save(dir: string, view: DeliveryView, lastSyncedAt?: string) {
  writePrivateFileAtomicSync(join(dir, "state.json"), JSON.stringify({ items: view.items, lastSyncedAt }));
}

function partial(serverId: string, taskId: string, item: DeliveryItem) {
  return join(transfersDir(serverId, taskId), item.sha256.toLowerCase() + ".part");
}

export async function readDeliveries(serverId: string, taskId: string): Promise<DeliveriesResponse> {
  const row = session(serverId, taskId);
  // If a transfer completes during this scan, let the UI poll once more.
  const syncing = !!row.sync || !!row.pending;
  const dir = join(sessionDir(serverId, taskId), "deliveries");
  const ids = await directory(dir).then(path => readdir(path)).catch(() => []);
  const deliveries: DeliveryView[] = [];
  let lastSyncedAt = row.lastSyncedAt;
  for (const id of ids.filter(isUuid)) {
    const local = await load(serverId, taskId, id).catch(() => undefined);
    if (!local) continue;
    if (typeof local.lastSyncedAt === "string" && (!lastSyncedAt || lastSyncedAt < local.lastSyncedAt)) {
      lastSyncedAt = local.lastSyncedAt;
    }
    const { view } = local;
    // Poll the partial file instead of rewriting state.json for every chunk.
    for (const item of view.manifest.items) {
      if (view.items[item.path].state !== "downloading") continue;
      const st = await regular(partial(serverId, taskId, item)).catch(() => undefined);
      view.items[item.path] = row.pending ? { state: "downloading", received: st?.size ?? 0 } : failed;
    }
    deliveries.push(view);
  }
  deliveries.sort((a, b) => Date.parse(b.manifest.createdAt) - Date.parse(a.manifest.createdAt));
  return { deliveries, syncing, offline: row.offline, workerOutdated: row.workerOutdated, lastSyncedAt };
}

async function targetPath(dir: string, path: string, create = false) {
  // POSIX names can denote streams or device names on Windows.
  if (process.platform === "win32" && path.split("/").some(p =>
    /:|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) throw Error("Unsupported local path");
  const root = join(dir, "files");
  const file = join(root, path);
  await directory(dirname(file), create);
  if (await regular(file)) {
    const actual = await realpath(file);
    if (!actual.startsWith((await realpath(root)) + sep)) throw Error("Invalid delivery path");
    return { file: actual, exists: true };
  }
  return { file, exists: false };
}

export async function deliveryFilePath(serverId: string, taskId: string, id: string, path: string) {
  if (!relativeDeliveryPath(path)) return;
  const local = await load(serverId, taskId, id).catch(() => undefined);
  if (local?.view.items[path]?.state !== "saved") return;
  const target = await targetPath(deliveryDir(serverId, taskId, id), path).catch(() => undefined);
  if (target?.exists) return target.file;
}

async function verified(file: string, item: DeliveryItem) {
  if ((await regular(file))?.size !== item.size) return false;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex") === item.sha256.toLowerCase();
}

type Copies = Map<string, { dir: string; path: string }>;

// A single writer owns this server. Only a verified complete part becomes
// visible under files/. Preserve interrupted transfers for the next request.
async function transfer(serverId: string, host: string, view: DeliveryView, item: DeliveryItem,
  copies: Copies, read: typeof workerReadStream, lastSyncedAt?: string) {
  const { id, taskId } = view.manifest;
  const dir = deliveryDir(serverId, taskId, id);
  const part = partial(serverId, taskId, item);
  const digest = item.sha256.toLowerCase();
  try {
    const target = await targetPath(dir, item.path, true);
    if (target.exists) {
      // Also recovers a crash between rename and the saved state write.
      if (view.items[item.path].state === "saved") return;
      if (!await verified(target.file, item)) throw Error("Destination occupied");
    } else {
      await directory(dirname(part), true);
      const existing = await regular(part);
      const offset = existing?.size ?? 0;
      view.items[item.path] = { state: "downloading", received: offset };
      save(dir, view, lastSyncedAt);
      const source = copies.get(digest);
      const copy = source && await targetPath(source.dir, source.path).catch(() => undefined);
      if (copy?.exists) {
        await copyFile(copy.file, part);
      } else if (!existing || offset < item.size) {
        const sink = createWriteStream(part, { flags: existing ? "a" : "wx", mode: 0o600 });
        const closed = finished(sink);
        try {
          await Promise.all([closed, read(host, { action: "deliveryRead", id: taskId, deliveryId: id,
            path: item.path, offset }, sink)]);
        } finally {
          sink.destroy();
          await closed.catch(() => {});
        }
      }
      await directory(dirname(part));
      if (!await verified(part, item)) {
        await unlink(part);
        throw Error("Delivery verification failed");
      }
      // A large transfer can outlive the directories checked at its start.
      await directory(dirname(target.file));
      if (await info(target.file)) throw Error("Destination occupied");
      await rename(part, target.file);
    }
    copies.set(digest, { dir, path: item.path });
    view.items[item.path] = { state: "saved" };
  } catch {
    view.items[item.path] = failed;
  }
  save(dir, view, lastSyncedAt);
}

async function download(serverId: string, taskId: string, host: string, deps: Deps,
  selection: DeliveryManifest[] | { id: string; path: string }) {
  const cached = await readDeliveries(serverId, taskId);
  const views = new Map(cached.deliveries.map(view => [view.manifest.id, view]));
  const copies: Copies = new Map();
  for (const view of cached.deliveries) {
    const dir = deliveryDir(serverId, taskId, view.manifest.id);
    for (const item of view.manifest.items) {
      if (view.items[item.path].state !== "saved") continue;
      copies.set(item.sha256.toLowerCase(), { dir, path: item.path });
    }
  }

  const read = deps.workerReadStream ?? workerReadStream;
  if (!Array.isArray(selection)) {
    const view = views.get(selection.id);
    const item = view?.manifest.items.find(i => i.path === selection.path && !i.auto);
    if (!view || !item) throw Error("Unknown manual file");
    return transfer(serverId, host, view, item, copies, read, cached.lastSyncedAt);
  }
  const work: DeliveryView[] = [];
  for (const manifest of selection) {
    const dir = await directory(deliveryDir(serverId, taskId, manifest.id), true);
    let view = views.get(manifest.id);
    if (!view) {
      if (await info(join(dir, "manifest.json"))) continue;
      view = initial(manifest);
      writePrivateFileAtomicSync(join(dir, "manifest.json"), JSON.stringify(manifest));
      views.set(manifest.id, view);
    }
    save(dir, view, cached.lastSyncedAt);
    work.push(view);
  }

  for (const view of work) {
    for (const item of view.manifest.items) {
      if (!item.auto) continue;
      await transfer(serverId, host, view, item, copies, read, cached.lastSyncedAt);
    }
  }
}

export function syncDeliveries(serverId: string, taskId: string, deps: Deps = {}) {
  const row = session(serverId, taskId);
  if (row.sync) return row.sync;
  async function sync() {
    const server = await enabledServer(serverId, deps.readServers);
    if (!server) throw Error("Server not enabled");
    const result = await (deps.workerSSH ?? workerSSH)(server.sshHost, { action: "deliveries", id: taskId })
      .catch(() => undefined);
    row.offline = !result;
    row.workerOutdated = result?.error === "Invalid worker operation";
    if (!result || row.workerOutdated) return;
    if (!Array.isArray(result.deliveries) || result.deliveries.length > MAX_LISTED_DELIVERIES) return;
    const manifests = result.deliveries.map(parseManifest).filter((m): m is DeliveryManifest => m?.taskId === taskId);
    if (manifests.length === result.deliveries.length) row.lastSyncedAt = new Date().toISOString();
    await enqueue(serverId, row, () => download(serverId, taskId, server.sshHost, deps, manifests));
  }
  row.sync = sync().finally(() => { row.sync = undefined; });
  return row.sync;
}

export function downloadItem(serverId: string, taskId: string, deliveryId: string, path: string, deps: Deps = {}) {
  const row = session(serverId, taskId);
  return enqueue(serverId, row, async () => {
    const server = await enabledServer(serverId, deps.readServers);
    if (!server || !isUuid(deliveryId) || !relativeDeliveryPath(path)) throw Error("Invalid file request");
    await download(serverId, taskId, server.sshHost, deps, { id: deliveryId, path });
  });
}
