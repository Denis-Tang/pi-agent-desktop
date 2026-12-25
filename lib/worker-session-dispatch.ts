import { isLocalRequest } from "./remote-access";
import { isUuid } from "./cloud-delivery";
import { enabledServer } from "./cloud-delivery-sync.ts";
import {
  HISTORY_READ_WAIT_MS, isWorkerStreamingBehavior, parseWorkerSessionId, validSendImages, WORKER_SESSION_SOURCE,
  type WorkerSessionInfo, type WorkerSessionProxy,
} from "./worker-chat";
import { workerProjectCwd, workerSessionMirrorPath } from "./worker-chat-paths";
import * as registry from "./worker-session-registry";
import * as mirror from "./worker-session-mirror";
import * as proxies from "./worker-session-proxy";
import { openSessionManagerPrefix } from "./session-reader";
import type { SessionInfo } from "./types";

type Core = typeof registry & typeof mirror & typeof proxies;
declare global {
  var __workerSessionTest: Core | undefined;
}
const modules = { ...registry, ...mirror, ...proxies };
const core = (): Core => globalThis.__workerSessionTest ?? modules;

export function workerConflict(req: Request) {
  return isLocalRequest(req)
    ? Response.json({ error: "Unsupported for Worker sessions", code: "worker_session" }, { status: 409 })
    : Response.json({ error: "Local desktop required" }, { status: 403 });
}

export function rejectWorker(req: Request, id: unknown) {
  if (parseWorkerSessionId(id)) return workerConflict(req);
}

export function workerFailure() {
  return Response.json({ error: "Worker unavailable" }, { status: 503 });
}

type Row = WorkerSessionInfo & { id: string; title?: string; updatedAt?: string; createdAt?: string };
function sessionInfo({ id, title, updatedAt, createdAt, ...worker }: Row) {
  const modified = updatedAt ?? createdAt ?? new Date(0).toISOString();
  return {
    id, source: WORKER_SESSION_SOURCE, worker,
    path: workerSessionMirrorPath(worker.serverId, worker.taskId),
    cwd: workerProjectCwd(worker.serverId, worker.repo),
    name: title, firstMessage: title || worker.repo, created: createdAt ?? modified, modified, messageCount: 0,
  } satisfies SessionInfo;
}

// Keep Worker rows out of the local catalogue, project resolution and file grants.
export async function workerRows(req: Request) {
  if (!isLocalRequest(req)) return [];
  try { return (await core().listWorkerSessions()).map(sessionInfo); }
  catch { return []; }
}

export function runningIds(req: Request | undefined, local: string[]) {
  return req && isLocalRequest(req) ? [...local, ...core().runningWorkerSessionIds()] : local;
}

export function pollWorkers(req?: Request) {
  // listWorkerSessions schedules the throttled refresh even without a sidebar.
  if (req && isLocalRequest(req)) void core().listWorkerSessions().catch(() => {});
}

export function watchWorkers(req: Request, listener: () => void) {
  pollWorkers(req);
  return isLocalRequest(req) ? core().onWorkerSessionsChanged(listener) : () => {};
}

function rejected(error = "Worker prompt rejected") {
  return Response.json({ error, code: "prompt_rejected", accepted: false }, { status: 409 });
}

function active(row: Row, proxy?: WorkerSessionProxy) {
  if (row.finished) return false;
  return row.state === "starting" || row.state === "running" || !!proxy?.isRunning?.()
    || !!proxy?.runState?.().isRunning || !!proxy?.isStreaming;
}

async function lookup(id: string): Promise<Row | Response> {
  const api = core();
  const ref = await api.workerSessionRef(id);
  const row = ref && (await api.listWorkerSessions()).find(item => item.id === id);
  if (!row) return Response.json({ error: "Session not found" }, { status: 404 });
  if (row.workerOutdated) return Response.json({ error: "Update Worker", code: "worker_outdated" }, { status: 409 });
  return row;
}

// undefined alone means a local id. Never fall back on a cache miss or transport error.
export async function readWorker(req: Request, id: string) {
  if (!parseWorkerSessionId(id)) return;
  if (!isLocalRequest(req)) return workerConflict(req);
  try {
    const row = await lookup(id);
    if (row instanceof Response) return row;
    const api = core();
    const ref = { serverId: row.serverId, taskId: row.taskId };
    const info = sessionInfo(row);
    const proxy = active(row, api.peekWorkerSessionProxy(ref)) ? api.getWorkerSessionProxy(ref) : undefined;
    const waitMs = HISTORY_READ_WAIT_MS;
    await proxy?.ready(waitMs);
    const server = proxy?.boundServer ?? (await enabledServer(ref.serverId).catch(() => undefined)) ?? null;
    let minBytes = proxy?.visibleBytes();
    for (let attempt = 1; ; attempt++) {
      const result = await api.syncWorkerSessionMirror(ref, { server, signal: req.signal, waitMs, minBytes });
      const visible = proxy?.visibleBytes() ?? result.size;
      if (attempt < 3 && minBytes !== undefined && visible > minBytes) {
        minBytes = visible;
        continue;
      }
      const offline = row.offline || result.offline;
      info.worker.offline = offline;
      const sm = openSessionManagerPrefix(result.path, Math.min(visible, result.size));
      return { sm, info, offline, proxy };
    }
  } catch { return workerFailure(); }
}

export async function workerAgent(req: Request, id: string,
  action: "status" | "command" | "lease" | ((proxy: WorkerSessionProxy) => Response),
) {
  if (!parseWorkerSessionId(id)) return;
  let prompt = false;
  let streaming = false;
  try {
    if (!isLocalRequest(req)) return workerConflict(req);
    const body = action === "command" ? await req.json().catch(() => null) : { type: "get_state" };
    prompt = body?.type === "prompt";
    streaming = prompt && body.streamingBehavior !== undefined;
    if (streaming && !isWorkerStreamingBehavior(body.streamingBehavior)) return rejected();
    if (!body) return rejected();
    if (!prompt && body.type !== "abort" && body.type !== "get_state") return workerConflict(req);
    const row = await lookup(id);
    if (row instanceof Response) return prompt ? rejected() : row;
    if (prompt && row.finished) return rejected();
    const proxy = core().getWorkerSessionProxy({ serverId: row.serverId, taskId: row.taskId });
    if (typeof action === "function") return action(proxy);
    if (action === "lease") {
      return Response.json({ success: true, running: active(row, proxy), awaitingInput: false, subagentsActive: false },
        { headers: { "Cache-Control": "no-store" } });
    }
    const { type, message = "", images, requestId, streamingBehavior } = body;
    // Running is the Worker's call (via the proxy): the cached row and the proxy's
    // own flag lag behind a run that ended unwatched (real phone, 2026-12-18).
    if (prompt && (row.offline || typeof message !== "string" ||
      !validSendImages(images) || (!message.trim() && !images?.length))) return rejected();
    const result = await proxy.send(prompt ? {
      type, message, ...(images ? { images } : {}), ...(isUuid(requestId) ? { requestId } : {}),
      ...(streaming ? { streamingBehavior } : {}),
    } : { type });
    if (result && typeof result === "object" &&
        (("accepted" in result && result.accepted === false) || ("ok" in result && result.ok === false) || "error" in result)) {
      return prompt ? rejected() : workerFailure();
    }
    if (action === "status") return Response.json({ running: true, state: result });
    return Response.json({ success: true, data: result });
  } catch (error) {
    // A streaming send can be accepted before SSH loses the reply. Do not mark
    // that as rejected: the composer would restore a draft that's already queued.
    if (streaming) {
      const refusal = error as { code?: string; accepted?: boolean; message?: string } | null;
      return refusal?.code === "prompt_rejected" && refusal.accepted === false
        ? rejected(refusal.message) : workerFailure();
    }
    return prompt ? rejected() : workerFailure();
  }
}
