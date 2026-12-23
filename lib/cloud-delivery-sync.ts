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
import { validSetupState, type WorkerSetupState } from "./worker-projects.ts";
import type { WorkerTask } from "../components/worker-task-client";
import type { readServers } from "./cloud-servers";
import type { Server } from "./cloud-hosts.ts";
import { WorkerFrameMismatch, workerReadStream, workerSSH } from "./worker-ssh.ts";

type Options = Partial<{ server: Server; readServers: typeof readServers; workerSSH: typeof workerSSH; workerReadStream: typeof workerReadStream }>;
type Session = {
  sync?: Promise<void>; listed?: boolean; again?: boolean; pending: number;
  offline: boolean; workerOutdated?: boolean; lastSyncedAt?: string;
  mismatches: Map<string, string>;
};
type Registry = { sessions: Map<string, Session>; servers: Map<string, Promise<void>> };
declare global {
  var __piCloudDeliverySync: Registry | undefined;
}
const registry: Registry = globalThis.__piCloudDeliverySync ??= { sessions: new Map(), servers: new Map() };

function session(serverId: string, taskId: string) {
  const key = sessionDir(serverId, taskId);
  let row = registry.sessions.get(key);
  if (!row) registry.sessions.set(key, row = { pending: 0, offline: false, mismatches: new Map() });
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

type TaskSummary = Pick<WorkerTask, "id" | "repo" | "base" | "branch" | "model" | "state">;

// Match worker/tasks.mjs. No output, errors, prompts or arbitrary extra fields.
function validBranch(value: unknown) {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 255
    && value !== "HEAD" && value !== "@" && !value.startsWith("-") && !value.endsWith(".")
    && !/[\p{Cc} ~^:?*\[\\]|\.\.|@\{/u.test(value)
    && value.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock"));
}

function summary(value: unknown): value is TaskSummary {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 6) return false;
  const { id, repo, base, branch, model, state } = value as TaskSummary;
  return isUuid(id) && typeof repo === "string" && !/\.git$/i.test(repo)
    && /^(?=[a-z0-9-]{1,39}\/)[a-z0-9]+(?:-[a-z0-9]+)*\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(repo)
    && validBranch(base) && validBranch(branch)
    && typeof model === "string" && model.length <= 256 && /^[^/\s\p{Cc}]+\/[^\s\p{Cc}]+$/u.test(model)
    && ["starting", "running", "completed", "failed", "stopped"].includes(state);
}

type ChatFields = { finished?: boolean; setup?: WorkerSetupState; title?: string; serverUpdatedAt?: string; runKey?: string; sessionBytes?: number };

function taskSummary(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { title, updatedAt, runKey, sessionBytes, finished, setup, ...task } = value as Record<string, unknown>;
  if (!summary(task)) return;
  const fields: ChatFields = {};
  if (finished !== undefined) {
    if (typeof finished !== "boolean") return;
    fields.finished = finished;
  }
  if (setup !== undefined) {
    if (!validSetupState(setup)) return;
    fields.setup = setup;
  }
  if (title !== undefined) {
    if (typeof title !== "string" || [...title].length > 200 || /[\r\n]/.test(title)) return;
    fields.title = title;
  }
  if (updatedAt !== undefined) {
    if (typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt))) return;
    fields.serverUpdatedAt = updatedAt;
  }
  if (runKey !== undefined) {
    if (!isUuid(runKey)) return;
    fields.runKey = runKey;
  }
  if (sessionBytes !== undefined) {
    if (typeof sessionBytes !== "number" || !Number.isSafeInteger(sessionBytes) || sessionBytes < 0) return;
    fields.sessionBytes = sessionBytes;
  }
  return { ...task, ...fields };
}

export async function rememberTasks(serverId: string, tasks: unknown) {
  if (!Array.isArray(tasks)) return false;
  const rows = tasks.map(taskSummary);
  if (!rows.every(row => row !== undefined)) return false;
  const updatedAt = new Date().toISOString();
  for (const task of rows) {
    const dir = await directory(sessionDir(serverId, task.id), true);
    const path = join(dir, "task.json");
    // The P1 panel still posts six fields. Keep a known run's metadata
    // across those writes, but never reuse its size after a state change.
    if (task.runKey === undefined) {
      const previous = await json(path).catch(() => undefined);
      if (previous?.id === task.id) {
        const { title, serverUpdatedAt, runKey, sessionBytes, finished, setup } = previous;
        const merged = taskSummary({ title, finished, setup, ...(previous.state === task.state
          ? { updatedAt: serverUpdatedAt, runKey, sessionBytes } : {}), ...task });
        if (merged) Object.assign(task, merged);
      }
    }
    writePrivateFileAtomicSync(path, JSON.stringify({ ...task, updatedAt }));
  }
  return true;
}

export async function cachedTasks(serverId: string) {
  if (!isUuid(serverId)) throw Error("Invalid server");
  const dir = join(cloudRoot(), serverId, "sessions");
  const ids = await directory(dir).then(path => readdir(path)).catch(() => []);
  const tasks: (TaskSummary & ChatFields & { updatedAt: string })[] = [];
  for (const id of ids.filter(isUuid)) {
    try {
      const folder = await directory(sessionDir(serverId, id));
      const { updatedAt, serverUpdatedAt, ...rest } = await json(join(folder, "task.json"));
      const task = taskSummary({ ...rest, updatedAt: serverUpdatedAt });
      if (task && task.id === id && typeof updatedAt === "string"
        && new Date(updatedAt).toISOString() === updatedAt) tasks.push({ ...task, updatedAt });
    } catch { /* A missing or invalid summary must not hide other tasks. */ }
  }
  return tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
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
  const view = initial(manifest, state?.items);
  const row = session(serverId, taskId);
  // A crash can leave the verified final file ahead of state.json. Persist
  // recovery once, without racing a transfer that owns the next state write.
  let recovered = false;
  for (const item of manifest.items) {
    if (view.items[item.path].state === "saved") continue;
    const target = await targetPath(dir, item.path).catch(() => undefined);
    if (target?.exists && await verified(target.file, item, row.mismatches).catch(() => false)) {
      view.items[item.path] = { state: "saved" };
      recovered = true;
    }
  }
  if (recovered && !row.pending) await save(dir, view, state?.lastSyncedAt);
  return { view, lastSyncedAt: state?.lastSyncedAt };
}

async function save(dir: string, view: DeliveryView, lastSyncedAt?: string) {
  await directory(dir);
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

async function verified(file: string, item: DeliveryItem, mismatches?: Map<string, string>) {
  const st = await regular(file);
  if (st?.size !== item.size) return false;
  // Polling can encounter a user file at an unfinished destination. Retry
  // verification only when that file changes. Never cache checks of .part.
  const stamp = [st.dev, st.ino, st.ctimeMs, st.mtimeMs, item.sha256].join(":");
  if (mismatches?.get(file) === stamp) return false;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const ok = hash.digest("hex") === item.sha256.toLowerCase();
  if (ok) mismatches?.delete(file);
  else mismatches?.set(file, stamp);
  return ok;
}

type Copies = Map<string, { dir: string; path: string }>;

// A single writer owns this server. Only a verified complete part becomes
// visible under files/. Preserve interrupted transfers for the next request.
async function transfer(server: Server, view: DeliveryView, item: DeliveryItem,
  copies: Copies, read: typeof workerReadStream, lastSyncedAt?: string) {
  const serverId = server.id;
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
      let existing = await regular(part);
      view.items[item.path] = { state: "downloading", received: existing?.size ?? 0 };
      await save(dir, view, lastSyncedAt);
      const source = copies.get(digest);
      const copy = source && await targetPath(source.dir, source.path).catch(() => undefined);
      let copied = false;
      if (copy?.exists) {
        await copyFile(copy.file, part);
        copied = await verified(part, item);
        if (!copied) {
          // The saved file belongs to the user. Discard only our bad copy.
          copies.delete(digest);
          await unlink(part);
          existing = undefined;
        }
      }
      const offset = existing?.size ?? 0;
      if (!copied && (!existing || offset < item.size)) {
        const sink = createWriteStream(part, { flags: existing ? "a" : "wx", mode: 0o600 });
        const closed = finished(sink);
        try {
          await Promise.all([closed, read(server, { action: "deliveryRead", id: taskId, deliveryId: id,
            path: item.path, offset }, sink, { size: item.size, sha256: item.sha256 })]);
        } finally {
          sink.destroy();
          await closed.catch(() => {});
        }
      }
      await directory(dirname(part));
      if (!copied && !await verified(part, item)) {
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
  } catch (error) {
    if (error instanceof WorkerFrameMismatch) {
      await directory(dirname(part)).then(() => unlink(part)).catch(() => {});
    }
    view.items[item.path] = failed;
  }
  await save(dir, view, lastSyncedAt);
}

async function download(server: Server, taskId: string, deps: Options,
  selection: DeliveryManifest[] | { id: string; path: string }) {
  const serverId = server.id;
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
    return transfer(server, view, item, copies, read, cached.lastSyncedAt);
  }
  const work: DeliveryView[] = [];
  for (const manifest of selection) {
    const dir = await directory(deliveryDir(serverId, taskId, manifest.id), true);
    let view = views.get(manifest.id);
    if (!view) {
      if (await info(join(dir, "manifest.json"))) continue;
      view = initial(manifest);
      await directory(dir);
      writePrivateFileAtomicSync(join(dir, "manifest.json"), JSON.stringify(manifest));
      views.set(manifest.id, view);
    }
    await save(dir, view, cached.lastSyncedAt);
    work.push(view);
  }

  for (const view of work) {
    for (const item of view.manifest.items) {
      if (!item.auto) continue;
      await transfer(server, view, item, copies, read, cached.lastSyncedAt);
    }
  }
}

export function syncDeliveries(serverId: string, taskId: string, deps: Options = {}) {
  const row = session(serverId, taskId);
  if (row.sync) {
    if (row.listed) row.again = true;
    return row.sync;
  }
  async function sync(server: Server) {
    const manifests: DeliveryManifest[] = [];
    let cursor: string | undefined;
    let count = 0;
    do {
      const result = await (deps.workerSSH ?? workerSSH)(server, { action: "deliveries", id: taskId, ...(cursor && { cursor }) })
        .catch(() => undefined);
      row.listed = true;
      row.offline = !result;
      row.workerOutdated = result?.error === "Invalid worker operation";
      if (!result || row.workerOutdated || !Array.isArray(result.deliveries)) return;
      const page = result.deliveries.slice(0, MAX_LISTED_DELIVERIES - count);
      count += page.length;
      manifests.push(...page.map(parseManifest).filter((m): m is DeliveryManifest => m?.taskId === taskId));
      if (result.next !== undefined && (typeof result.next !== "string" || !result.next || !page.length)) return;
      cursor = result.next;
    } while (cursor && count < MAX_LISTED_DELIVERIES);
    if (manifests.length === count) row.lastSyncedAt = new Date().toISOString();
    await enqueue(serverId, row, () => download(server, taskId, deps, manifests));
  }
  row.sync = (async () => {
    try {
      const server = deps.server ?? await enabledServer(serverId, deps.readServers);
      if (!server || server.id !== serverId) throw Error("Server not enabled");
      do {
        row.again = row.listed = false;
        await sync(server);
      } while (row.again);
    } finally {
      row.sync = undefined;
    }
  })();
  return row.sync;
}

export function downloadItem(serverId: string, taskId: string, deliveryId: string, path: string, deps: Options = {}) {
  const row = session(serverId, taskId);
  const endpoint = deps.server ?? enabledServer(serverId, deps.readServers).catch(() => undefined);
  return enqueue(serverId, row, async () => {
    const server = await endpoint;
    if (!server || server.id !== serverId || !isUuid(deliveryId) || !relativeDeliveryPath(path)) throw Error("Invalid file request");
    await download(server, taskId, deps, { id: deliveryId, path });
  });
}
