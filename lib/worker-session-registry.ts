import { lstat, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { cachedTasks, rememberTasks } from "./cloud-delivery-sync.ts";
import { readServers } from "./cloud-servers";
import type { Server } from "./cloud-hosts.ts";
import {
  compareVersions, LIST_REFRESH_MS, MIN_CHAT_WORKER_VERSION, parseWorkerSessionId, workerSessionId,
  type WorkerSessionInfo, type WorkerSessionRef, type WorkerTaskState,
} from "./worker-chat.ts";
import { workerProjectCwd } from "./worker-chat-paths.ts";
import { syncWorkerSessionMirror } from "./worker-session-mirror.ts";
import { MIN_PROJECT_WORKER_VERSION } from "./worker-projects.ts";
import { workerSSH } from "./worker-ssh.ts";

type Task = Awaited<ReturnType<typeof cachedTasks>>[number];
type Row = WorkerSessionInfo & { id: string; cwd: string; title?: string; updatedAt: string; runKey?: string; sessionBytes?: number };
type Refresh = { last: number; busy: boolean; probed?: number; outdated?: boolean; projectsCapable?: boolean; offline?: boolean };
type Watcher = { tracking(): boolean; update(row: Row): void };
type Registry = {
  rows: Map<string, Row>;
  written: Map<string, string>;
  watchers: Map<string, Watcher>;
  listeners: Set<() => void>;
  onServerRemoved?: (serverId: string) => void;
  servers: Map<string, Refresh>;
  poll?: Promise<void>;
};
declare global {
  var __piWorkerRegistry: Registry | undefined;
}
const registry: Registry = globalThis.__piWorkerRegistry ??= {
  rows: new Map(), written: new Map(), watchers: new Map(), listeners: new Set(), servers: new Map(),
};

export const activeWorkerState = (state?: WorkerTaskState) => state === "starting" || state === "running";
export const workerRow = (ref: WorkerSessionRef) => registry.rows.get(workerSessionId(ref));

function notify() {
  for (const listener of registry.listeners) listener();
}

export function watchWorkerTask(ref: WorkerSessionRef, watcher: Watcher) {
  registry.watchers.set(workerSessionId(ref), watcher);
}

export function unwatchWorkerTask(ref: WorkerSessionRef) {
  registry.watchers.delete(workerSessionId(ref));
}

export function onWorkerServerRemoved(handler: (serverId: string) => void) {
  registry.onServerRemoved = handler;
}

/**
 * Drop the 10-minute version probe cache after an explicit install/probe or
 * server configuration edit so outdated/project capability flags update promptly.
 */
export function invalidateWorkerServerCache(serverId?: string, version?: string) {
  let changed = false;
  if (serverId !== undefined) {
    const status = registry.servers.get(serverId) ?? (version !== undefined ? { last: -Infinity, busy: false } : undefined);
    if (status) {
      if (version !== undefined) {
        status.outdated = compareVersions(version, MIN_CHAT_WORKER_VERSION) < 0;
        status.projectsCapable = compareVersions(version, MIN_PROJECT_WORKER_VERSION) >= 0;
        status.offline = false;
        status.probed = Date.now();
        registry.servers.set(serverId, status);
      } else {
        status.probed = undefined;
        status.last = -Infinity;
      }
      for (const row of registry.rows.values()) {
        if (row.serverId !== serverId) continue;
        if (version !== undefined) {
          if (row.offline !== false || row.workerOutdated !== status.outdated || row.projectsCapable !== status.projectsCapable) {
            row.offline = false;
            row.workerOutdated = status.outdated;
            row.projectsCapable = status.projectsCapable;
            changed = true;
          }
        }
      }
    }
  } else {
    for (const status of registry.servers.values()) {
      status.probed = undefined;
      status.last = -Infinity;
    }
  }
  if (changed) notify();
}

export function setWorkerRun(ref: WorkerSessionRef, state: WorkerTaskState, runKey?: string, sessionBytes?: number) {
  const row = workerRow(ref);
  if (!row) return;
  registry.rows.set(row.id, { ...row, state, runKey, sessionBytes });
  notify();
}

function rowFor(server: Server, task: Task): Row {
  const ref = { serverId: server.id, taskId: task.id };
  const { repo, base, branch, model, state, finished, setup, title, runKey, sessionBytes } = task;
  const status = registry.servers.get(server.id);
  return {
    ...ref, id: workerSessionId(ref), serverName: server.name, cwd: workerProjectCwd(server.id, repo),
    repo, base, branch, model, state, finished, setup, title, runKey, sessionBytes,
    updatedAt: task.serverUpdatedAt ?? task.updatedAt,
    offline: !server.enabled || !!status?.offline, workerOutdated: status?.outdated, projectsCapable: status?.projectsCapable,
  };
}

async function projectDirectory(cwd: string) {
  // The cache reader already verified cloud/<server>. Never traverse a link
  // in repos/<owner>/<repo> when creating the presentation-only directory.
  for (const path of [dirname(dirname(cwd)), dirname(cwd), cwd]) {
    await mkdir(path, { mode: 0o700 }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(path)).isDirectory()) throw Error("Invalid worker project");
  }
}

function fromCache(server: Server, task: Task) {
  const row = rowFor(server, task);
  const existing = registry.rows.get(row.id);
  // The proxy can be ahead of task.json between two list polls.
  // A finished checkout can never start another run, even if follow is retrying.
  if (existing && !(row.finished && !existing.finished) && (registry.written.get(row.id) === task.updatedAt ||
    registry.watchers.get(row.id)?.tracking() || (activeWorkerState(existing.state) && !activeWorkerState(row.state)))) {
    existing.serverName = server.name;
    existing.offline = row.offline;
    return existing;
  }
  registry.written.set(row.id, task.updatedAt);
  registry.rows.set(row.id, row);
  registry.watchers.get(row.id)?.update(row);
  return row;
}

export async function workerSessionRef(id: string): Promise<WorkerSessionRef | undefined> {
  const ref = parseWorkerSessionId(id);
  if (!ref) return;
  const server = (await readServers()).servers.find(s => s.id === ref.serverId);
  if (!server) return;
  const task = (await cachedTasks(server.id)).find(t => t.id === ref.taskId);
  if (!task) return;
  fromCache(server, task);
  return ref;
}

async function refresh(server: Server, status: Refresh) {
  let changed = false;
  try {
    if (!status.probed || Date.now() - status.probed >= 600_000) {
      const probe = await workerSSH(server, { action: "probe", serverId: server.id, versionOnly: true });
      if (typeof probe.version !== "string") throw Error("Worker unavailable");
      status.outdated = compareVersions(probe.version, MIN_CHAT_WORKER_VERSION) < 0;
      status.projectsCapable = compareVersions(probe.version, MIN_PROJECT_WORKER_VERSION) >= 0;
      status.probed = Date.now();
    }
    // An accepted send or an end may replace a row while list is in flight.
    // Never overwrite a newer proxy transition with that earlier snapshot.
    const before = new Map(registry.rows);
    const changedDuringList = (id: string) => before.has(id) && before.get(id) !== registry.rows.get(id);
    const { tasks } = await workerSSH(server, { action: "list", serverId: server.id });
    if (!Array.isArray(tasks)) throw Error("Invalid worker list");
    const summaries = tasks
      .filter(task => !changedDuringList(workerSessionId({ serverId: server.id, taskId: task.id })))
      .map(({ id, repo, base, branch, model, state, finished, setup, title, updatedAt, runKey, sessionBytes }) =>
        ({ id, repo, base, branch, model, state, finished, setup, title, updatedAt, runKey, sessionBytes }));
    if (!await rememberTasks(server.id, summaries)) throw Error("Invalid worker list");
    status.offline = false;
    const listed = new Set(tasks.map(t => t.id));
    for (const task of await cachedTasks(server.id)) {
      if (!listed.has(task.id)) continue;
      const row = rowFor(server, task);
      registry.written.set(row.id, task.updatedAt);
      if (changedDuringList(row.id)) continue;
      const previous = registry.rows.get(row.id);
      const watcher = registry.watchers.get(row.id);
      if (!row.finished && activeWorkerState(previous?.state) && !activeWorkerState(row.state)) {
        if (watcher?.tracking()) continue; // follow publishes completion after the mirror
        await syncWorkerSessionMirror(row, {
          server,
          ...(row.sessionBytes !== undefined ? { minBytes: row.sessionBytes } : {}),
        });
        if (registry.rows.get(row.id) !== previous || watcher?.tracking()) continue;
      }
      // A legacy server supplies no timestamp. Its local cache write alone
      // must not invalidate every sidebar on every poll.
      if (previous && !task.serverUpdatedAt && previous.state === row.state) row.updatedAt = previous.updatedAt;
      if (JSON.stringify(previous) !== JSON.stringify(row)) {
        registry.rows.set(row.id, row);
        watcher?.update(row);
        changed = true;
      }
    }
  } catch {
    status.offline = true;
  } finally {
    status.busy = false;
    for (const row of registry.rows.values()) {
      if (row.serverId !== server.id) continue;
      if (row.offline !== !!status.offline || row.workerOutdated !== status.outdated || row.projectsCapable !== status.projectsCapable) changed = true;
      row.offline = !!status.offline;
      row.workerOutdated = status.outdated;
      row.projectsCapable = status.projectsCapable;
    }
    if (changed) notify();
  }
}

function schedule(server: Server) {
  if (!server.enabled) return;
  const status = registry.servers.get(server.id) ?? { last: -Infinity, busy: false };
  if (status.busy || Date.now() - status.last < LIST_REFRESH_MS) return;
  status.last = Date.now();
  status.busy = true;
  registry.servers.set(server.id, status);
  void refresh(server, status);
}

export async function listWorkerSessions(): Promise<(WorkerSessionInfo & { id: string })[]> {
  const { servers } = await readServers();
  const knownServerIds = new Set(servers.map(s => s.id));
  const removedServerIds = new Set<string>();
  for (const [id, row] of registry.rows) {
    if (!knownServerIds.has(row.serverId)) {
      registry.rows.delete(id);
      registry.written.delete(id);
      registry.watchers.delete(id);
      removedServerIds.add(row.serverId);
    }
  }
  for (const serverId of registry.servers.keys()) {
    if (!knownServerIds.has(serverId)) {
      registry.servers.delete(serverId);
      removedServerIds.add(serverId);
    }
  }
  for (const serverId of removedServerIds) {
    registry.onServerRemoved?.(serverId);
  }
  const groups = await Promise.all(servers.map(async server => {
    const rows = (await cachedTasks(server.id)).map(task => fromCache(server, task));
    schedule(server);
    return rows;
  }));
  const rows = groups.flat();
  await Promise.all([...new Set(rows.map(r => r.cwd))].map(projectDirectory));
  return rows;
}

export function runningWorkerSessionIds(): string[] {
  registry.poll ??= listWorkerSessions().then(() => {}, () => {}).finally(() => { registry.poll = undefined; });
  return [...registry.rows.values()].filter(r => activeWorkerState(r.state)).map(r => r.id);
}

export function onWorkerSessionsChanged(listener: () => void): () => void {
  registry.listeners.add(listener);
  return () => { registry.listeners.delete(listener); };
}
