import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isSha256, isUuid, MAX_FILE_BYTES, relativeDeliveryPath } from "./cloud-delivery.ts";
import { HostIssue, ServerEndpointChanged, sshFailure, sshOptions, sshProcessOptions, sshText, withWorkerTransport, type Server } from "./cloud-hosts.ts";
import { EVENT_MAX_BYTES, validHistoryRequest, validFollowRequest } from "../worker/chat.mjs";
import {
  FOLLOW_IDLE_TIMEOUT_MS, isWorkerStreamingBehavior, MIN_STREAMING_WORKER_VERSION, parseFollowLine, parseHistoryHeader,
  supportsWorkerStreaming, type FollowFrame, type HistoryHeader, type WorkerStreamingBehavior,
} from "./worker-chat.ts";
import {
  validProjectsRequest, validProjectSetRequest, validClearCacheRequest,
  validDeleteProjectRequest, validFinishRequest, validSetupLogRequest,
} from "./worker-projects.ts";

export { HostIssue, ServerEndpointChanged };

const projectRequests = new Map([
  ["projects", validProjectsRequest], ["projectSet", validProjectSetRequest], ["clearCache", validClearCacheRequest],
  ["deleteProject", validDeleteProjectRequest], ["finish", validFinishRequest], ["setupLog", validSetupLogRequest],
]);
export const isProjectAction = (action: string) => projectRequests.has(action);

const actions = new Set(["install", "probe", "authStart", "authFinish", "authStatus", "list", "start", "send", "status", "stop", "diff", "pr", "prStatus", "merge", ...projectRequests.keys()]);
const taskActions = new Set(["start", "send", "status", "stop", "diff", "pr", "prStatus", "merge", "finish", "setupLog"]);

type ReadRequest = { action: "deliveryRead"; id: string; deliveryId: string; path: string; offset: number };
export type WorkerRequest = {
  action: string; versionOnly?: boolean; id?: string; cursor?: string; serverId?: string; deliveryId?: string; path?: string; offset?: number;
  images?: unknown; prompt?: string; requestId?: string; repo?: string; base?: string; setup?: string | null; confirm?: string; force?: true;
  streamingBehavior?: WorkerStreamingBehavior; expectedRunKey?: string;
};

export function validWorkerRequest(data: unknown): data is WorkerRequest {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const { action, id, deliveryId, path, offset, cursor, streamingBehavior, expectedRunKey } = data as WorkerRequest;
  if (streamingBehavior !== undefined && !(action === "send" && isWorkerStreamingBehavior(streamingBehavior))) return false;
  if (expectedRunKey !== undefined && (streamingBehavior === undefined || !isUuid(expectedRunKey))) return false;
  if (action === "history") return validHistoryRequest(data);
  if (action === "follow") return validFollowRequest(data);
  if (action === "deliveries") return isUuid(id) && (cursor === undefined || typeof cursor === "string" && !!cursor);
  if (action === "deliveryRead") return isUuid(id) && isUuid(deliveryId) && !!relativeDeliveryPath(path)
    && typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0;
  return actions.has(action) && (!taskActions.has(action) || isUuid(id)) && (projectRequests.get(action)?.(data) ?? true);
}

const files = ["package.json", "package-lock.json", "main.mjs", "bridge.mjs", "tasks.mjs", "run.mjs", "publish.mjs", "git.mjs", "auth.mjs", "deliver.mjs", "chat.mjs", "events.mjs", "history.mjs", "follow.mjs", "project.mjs", "projects.mjs", "environment.mjs"];
async function installer() {
  const source = (name: string) => readFile(join(process.cwd(), "worker", name), "utf8");
  const bundle = Object.fromEntries(await Promise.all(files.map(async name => [name, await source(name)])));
  return `${await source("install.mjs")}\ninstall(${JSON.stringify(bundle)});\n`;
}

const absent = { installed: false, authorized: false, github: false, models: [] };
const dir = '"$HOME/.pi-worker"';
const entry = 'if test -S rpc.sock; then entry=current/bridge.mjs; else entry=current/main.mjs; fi';
const rpc = `cd ${dir} || exit 1; ${entry}; exec node "$entry"`;
const deploy = `umask 077; mkdir -p ${dir} && cd ${dir} && flock -n install.lock node --input-type=module -`;
const probe = `if test -f ${dir}/current/main.mjs; then ${rpc}; else echo '${JSON.stringify(absent)}'; fi`;

// Send only the read-only probe to candidates. Never send the user's RPC
// (in particular, installation or authorization input) until SSH verifies it.
function verifyHost(host: string) {
  return (address: string, signal: AbortSignal) =>
    sshText(sshOptions(host, probe, address), '{"action":"probe"}', 8000, signal);
}

/** The version check failed before any mutating streaming send was attempted. */
export class WorkerStreamingPreflightError extends Error {
  constructor(cause: unknown) { super("Could not verify Worker version", { cause }); }
}

export async function workerSSH(server: Server, data: WorkerRequest, signal?: AbortSignal): Promise<Record<string, unknown>> {
  if (!validWorkerRequest(data) || (data.serverId !== undefined && data.serverId !== server?.id)) throw Error("Invalid worker request");
  if (["deliveryRead", "history", "follow"].includes(data.action)) throw Error("Binary worker request");
  if (data.streamingBehavior !== undefined) {
    // Old Workers ignore the new field and may launch an ordinary run if idle.
    // Check at send time, not via the registry's eventually consistent probe cache.
    const { version } = await workerSSH(server, { action: "probe", serverId: server.id, versionOnly: true }, signal)
      .catch(error => {
        if (error instanceof ServerEndpointChanged) throw error;
        throw new WorkerStreamingPreflightError(error);
      });
    if (!supportsWorkerStreaming(version)) {
      return { code: "worker_outdated", error: `Update Worker to ${MIN_STREAMING_WORKER_VERSION}` };
    }
  }
  const install = data.action === "install";
  const command = install ? deploy : data.action === "probe" ? probe : taskActions.has(data.action)
    ? `umask 077; cd ${dir} || exit 1; ${entry}; exec flock -o -w 5 ${data.id}.lock node "$entry"` : rpc;
  const input = install ? await installer() : JSON.stringify(data);
  const timeout = install ? 300000 : data.action === "projects" ? 40000 : 60000;
  const { value, address } = await withWorkerTransport(server, command, signal, verifyHost(server.sshHost), ({ args, executable }) =>
    sshText(args, input, timeout, signal, executable));
  if (install) return workerSSH(server, { action: "probe", serverId: server.id }, signal);
  const result = JSON.parse(value);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw Error("Invalid worker response");
  // Only the local transport can attest to rediscovery.
  delete result.sshIssue;
  delete result.rediscoveredAddress;
  if (address) result.rediscoveredAddress = address;
  return result;
}

export class WorkerFrameMismatch extends Error {}

// Only the first line is text. Keep backpressure all the way to SSH and wait
// for both the file write and the process exit (either can fail independently).
export async function workerReadStream(server: Server, req: ReadRequest, sink: Writable, {
  size, sha256, signal, idleMs = 60_000, spawn: start = spawn,
}: { size: number; sha256: string; signal?: AbortSignal; idleMs?: number; spawn?: typeof spawn }) {
  if (req.action !== "deliveryRead" || !validWorkerRequest(req) || signal?.aborted) {
    sink.destroy();
    throw Error("Invalid or cancelled worker read");
  }
  try {
    await withWorkerTransport(server, rpc, signal, verifyHost(server.sshHost), read);
  } catch (error) {
    sink.destroy();
    if (error instanceof WorkerFrameMismatch || error instanceof HostIssue || error instanceof ServerEndpointChanged) throw error;
    throw Error("Worker file transfer failed");
  }

  async function read({ executable, args }: { executable: string; args: string[] }) {
    const child = start(executable, args, sshProcessOptions());
    let stderr = "";
    child.stderr.on("data", chunk => { if (stderr.length < 4096) stderr += chunk.toString(); });
    const stop = new AbortController();
    const cancel = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    const timer = setTimeout(() => stop.abort(), idleMs);
    async function* payload(source: AsyncIterable<Buffer>) {
      let line = Buffer.alloc(0);
      let remaining: number | undefined;
      for await (let chunk of source) {
        timer.refresh();
        if (remaining === undefined) {
          const end = chunk.indexOf(10);
          const length = end < 0 ? chunk.length : end;
          if (line.length + length > 4096) throw Error("Invalid worker header");
          line = Buffer.concat([line, chunk.subarray(0, length)]);
          if (end < 0) continue;
          const header = JSON.parse(line.toString("utf8"));
          if (header?.ok === true && size !== undefined && (header.size !== size
            || !isSha256(header.sha256) || header.sha256.toLowerCase() !== sha256.toLowerCase())) {
            throw new WorkerFrameMismatch("Worker file does not match the manifest");
          }
          if (header?.ok !== true || "error" in header || !isSha256(header.sha256)
            || !Number.isSafeInteger(header.size) || header.size < req.offset || header.size > MAX_FILE_BYTES) {
            throw Error("Invalid worker header");
          }
          remaining = header.size - req.offset;
          chunk = chunk.subarray(end + 1);
        }
        remaining -= chunk.length;
        if (remaining < 0) throw Error("Excess worker data");
        if (chunk.length) yield chunk;
      }
      if (remaining !== 0) throw Error("Incomplete worker data");
    }
    try {
      const closed = once(child, "close", { signal: cancel }).then(([code]) => {
        if (code !== 0) throw sshFailure(code, stderr, child.stdout.readableLength > 0 || received);
      });
      let received = false;
      child.stdin.on("error", () => { /* close reports early SSH exit */ });
      child.stdin.end(JSON.stringify(req));
      // A failed SSH connection can end stdout before close reports exit 255.
      // Attach the sink only after data arrives, so one retry can still use it.
      await Promise.race([once(child.stdout, "readable", { signal: cancel }), closed]);
      if (!child.stdout.readableLength) {
        await closed;
        throw Error("Empty worker response");
      }
      received = true;
      await Promise.all([closed, pipeline(child.stdout, payload, sink, { signal: cancel })]);
    } catch (error) {
      stop.abort();
      child.kill();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

type StreamOptions = { signal?: AbortSignal; idleMs?: number; spawn?: typeof spawn };
type HistoryReply = Exclude<HistoryHeader, { error: string }>;

// Only retry address discovery before the first byte. Once streaming starts the
// caller owns the cursor, and only it knows which bytes/events were committed.
async function chatStream<T>(server: Server, request: WorkerRequest, options: StreamOptions,
  consume: (source: AsyncIterable<Buffer>, tick: () => void, signal: AbortSignal) => Promise<T>) {
  const { signal, spawn: start = spawn, idleMs = 60_000 } = options;
  if (!validWorkerRequest(request)) throw Error("Invalid worker request");
  try {
    const result = await withWorkerTransport(server, rpc, signal, verifyHost(server.sshHost), async ({ executable, args }) => {
      const child = start(executable, args, sshProcessOptions());
      const stop = new AbortController();
      const cancel = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
      const timer = setTimeout(() => stop.abort(), idleMs);
      let stderr = "", received = false;
      child.stderr.on("data", chunk => { if (stderr.length < 4096) stderr += chunk.toString(); });
      child.stdin.on("error", () => { /* reported on close */ });
      const closed = once(child, "close", { signal: cancel }).then(([code]) => {
        if (code !== 0) throw sshFailure(code, stderr, received || child.stdout.readableLength > 0);
      });
      try {
        child.stdin.end(JSON.stringify(request));
        await Promise.race([once(child.stdout, "readable", { signal: cancel }), closed]);
        if (!child.stdout.readableLength) {
          await closed;
          throw Error("Empty worker response");
        }
        received = true;
        const [value] = await Promise.all([
          consume(child.stdout, () => timer.refresh(), cancel), closed,
        ]);
        return value;
      } catch (error) {
        stop.abort();
        child.kill();
        throw error;
      } finally { clearTimeout(timer); }
    });
    return result.value;
  } catch (error) {
    if (error instanceof HostIssue || error instanceof ServerEndpointChanged) throw error;
    throw Error("Worker stream unavailable");
  }
}

export async function workerHistoryRead(server: Server, req: { id: string; offset: number; tailSha256?: string },
  sink: Writable, options: StreamOptions = {}): Promise<HistoryReply> {
  try {
    return await chatStream(server, { ...req, action: "history" }, options, async (source, tick, signal) => {
      let header: HistoryReply | undefined;
      async function* payload() {
        let line = Buffer.alloc(0), remaining = 0;
        for await (let chunk of source) {
          tick();
          if (!header) {
            const end = chunk.indexOf(10);
            const length = end < 0 ? chunk.length : end;
            if (line.length + length > 4096) throw Error("Invalid history header");
            line = Buffer.concat([line, chunk.subarray(0, length)]);
            if (end < 0) continue;
            const parsed = parseHistoryHeader(JSON.parse(line.toString()));
            if (!parsed || "error" in parsed || ("offset" in parsed && parsed.offset !== req.offset)) {
              throw Error("Invalid history header");
            }
            header = parsed;
            remaining = "reset" in parsed ? 0 : parsed.length;
            chunk = chunk.subarray(end + 1);
          }
          remaining -= chunk.length;
          if (remaining < 0) throw Error("Excess history data");
          if (chunk.length) yield chunk;
        }
        if (!header || remaining) throw Error("Incomplete history");
      }
      await pipeline(payload(), sink, { signal });
      return header!;
    });
  } catch (error) {
    sink.destroy();
    throw error;
  }
}

export async function workerFollow(server: Server, req: { id: string; runKey?: string; afterSeq?: number },
  onFrame: (frame: FollowFrame) => void | Promise<void>, options: StreamOptions = {}) {
  return chatStream(server, { ...req, action: "follow" }, { idleMs: FOLLOW_IDLE_TIMEOUT_MS, ...options },
    async (source, tick, signal) => {
      let parts: Buffer[] = [], length = 0, first = true, ended = false;
      for await (let chunk of source) {
        while (chunk.length) {
          signal.throwIfAborted();
          const end = chunk.indexOf(10);
          const part = end < 0 ? chunk : chunk.subarray(0, end);
          length += part.length;
          if (length > EVENT_MAX_BYTES + 4096) throw Error("Oversized worker frame");
          parts.push(part);
          if (end < 0) break;
          const frame = parseFollowLine(Buffer.concat(parts, length).toString());
          if (!frame || ended || frame.kind === "error" || first !== (frame.kind === "header")) {
            throw Error("Invalid worker frame");
          }
          first = false;
          ended = frame.kind === "end";
          parts = [];
          length = 0;
          tick();
          if (frame.kind === "end") delete frame.error;
          await onFrame(frame);
          chunk = chunk.subarray(end + 1);
        }
      }
      if (first || length) throw Error("Incomplete worker stream");
    });
}
