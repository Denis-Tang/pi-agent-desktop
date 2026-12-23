import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, open, readFile, rename, truncate, unlink } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { writePrivateFileAtomicSync } from "./atomic-file.ts";
import { cachedTasks, enabledServer } from "./cloud-delivery-sync.ts";
import type { Server } from "./cloud-hosts.ts";
import { workerMirrorStatePath, workerSessionMirrorPath } from "./worker-chat-paths.ts";
import { HISTORY_TAIL_CHECK_BYTES, type WorkerSessionRef } from "./worker-chat.ts";
import { workerHistoryRead } from "./worker-ssh.ts";

export interface MirrorResult {
  /** The local mirror, or null when nothing was ever mirrored (show an empty transcript; never open it with the SDK). */
  path: string | null;
  /** Mirrored bytes (complete JSONL lines only). */
  size: number;
  offline: boolean;
}

type MirrorFlight = {
  promise: Promise<MirrorResult>;
  controller: AbortController;
  waiters: number;
};

declare global {
  var __piWorkerMirrors: Map<string, MirrorFlight> | undefined;
}
const activeFlights = globalThis.__piWorkerMirrors ??= new Map<string, MirrorFlight>();

async function regular(path: string) {
  const st = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (st && (!st.isFile() || st.nlink !== 1)) throw Error("Invalid mirror");
  return st;
}

async function local(path: string, state: string, offline = true): Promise<MirrorResult> {
  const empty = { path: null, size: 0, offline };
  if (!await regular(state)) return empty;
  const { size } = JSON.parse(await readFile(state, "utf8"));
  const st = await regular(path);
  if (!st || !Number.isSafeInteger(size) || size <= 0 || size > st.size) return empty;
  return { path, size, offline };
}

async function tail(path: string, size: number) {
  const f = await open(path, "r");
  try {
    const buffer = Buffer.alloc(Math.min(size, HISTORY_TAIL_CHECK_BYTES));
    const { bytesRead } = await f.read(buffer, 0, buffer.length, size - buffer.length);
    if (bytesRead !== buffer.length) throw Error("Short mirror");
    return buffer;
  } finally { await f.close(); }
}

async function download(ref: WorkerSessionRef, path: string, state: string, signal: AbortSignal,
  endpoint: Promise<Server | null | undefined>, minBytes?: number) {
  const task = (await cachedTasks(ref.serverId)).find(t => t.id === ref.taskId);
  if (!task) throw Error("Unknown task");
  const current = await local(path, state, false);
  let size = current.size;
  // A failed append can leave bytes past the last committed line.
  const st = await regular(path);
  if (st && st.size > size) await truncate(path, size);
  if (minBytes !== undefined && size >= minBytes) return current;
  if (minBytes === undefined && task.sessionBytes === size) return current;
  const server = await endpoint;
  if (!server || server.id !== ref.serverId) throw Error("Worker unavailable");
  const temp = path + "." + randomUUID() + ".tmp";
  const partial = path + ".part";
  let offset = size, staged = 0, published = 0, complete = 0, reset = false;
  let suffix = size ? await tail(path, size) : Buffer.alloc(0);
  let hash = createHash("sha256");
  const commit = () => writePrivateFileAtomicSync(state, JSON.stringify({ size, sha256: hash.copy().digest("hex") }));
  try {
    // Only complete lines count toward mirror.json.size. The uncommitted
    // suffix can resume too, provided history verifies the combined tail.
    const part = await regular(partial);
    if (part) {
      await rename(partial, temp);
      staged = part.size;
      offset += staged;
      suffix = Buffer.concat([suffix, await tail(temp, staged)]).subarray(-HISTORY_TAIL_CHECK_BYTES);
    }
    for (;;) {
      signal.throwIfAborted();
      const req = { id: ref.taskId, offset, ...(offset ? { tailSha256: createHash("sha256").update(suffix).digest("hex") } : {}) };
      const sink = createWriteStream(temp, { flags: staged ? "a" : "w", mode: 0o600 });
      const reply = await workerHistoryRead(server, req, sink, { signal });
      if ("reset" in reply) {
        if (reset || !offset) throw Error("Unstable history");
        reset = true;
        offset = staged = published = complete = 0;
        suffix = Buffer.alloc(0);
        hash = createHash("sha256");
        continue;
      }
      if (!reply.length && offset < reply.size) throw Error("Incomplete history");
      // Scan only the new bytes. A line can span any number of RPCs, even
      // inside a UTF-8 character. Never append an unverified RPC to the mirror.
      if (reply.length) {
        for await (const chunk of createReadStream(temp, { start: staged })) {
          const newline = chunk.lastIndexOf(10);
          if (newline >= 0) complete = staged + newline + 1;
          staged += chunk.length;
          suffix = Buffer.concat([suffix, chunk]).subarray(-HISTORY_TAIL_CHECK_BYTES);
        }
      }
      offset += reply.length;
      if (!reset && complete > published) {
        if (!published && size) {
          for await (const chunk of createReadStream(path)) hash.update(chunk);
        }
        const lines = createReadStream(temp, { start: published, end: complete - 1 });
        await pipeline(lines, async function* (source) {
          for await (const chunk of source) { hash.update(chunk); yield chunk; }
        }, createWriteStream(path, { flags: "a", mode: 0o600 }));
        size += complete - published;
        published = complete;
        commit();
      }
      if (offset >= reply.size) break;
    }
    if (staged > complete) {
      if (!complete && !reset) await rename(temp, partial);
      else {
        const partTemp = temp + ".part";
        try {
          await pipeline(createReadStream(temp, { start: complete }),
            createWriteStream(partTemp, { flags: "wx", mode: 0o600 }));
          await rename(partTemp, partial);
        } finally { await unlink(partTemp).catch(() => {}); }
      }
    }
    if (reset) {
      await truncate(temp, complete);
      for await (const chunk of createReadStream(temp)) hash.update(chunk);
      await rename(temp, path);
      size = complete;
      commit();
    }
    return { path: size ? path : null, size, offline: size < (minBytes ?? 0) };
  } finally { await unlink(temp).catch(() => {}); }
}

/** Bring the mirror up to date (at least `minBytes` when given); see the design doc, section 3. */
export async function syncWorkerSessionMirror(
  ref: WorkerSessionRef,
  options?: { signal?: AbortSignal; waitMs?: number; minBytes?: number; server?: Server | null },
): Promise<MirrorResult> {
  const path = workerSessionMirrorPath(ref.serverId, ref.taskId);
  const state = workerMirrorStatePath(ref.serverId, ref.taskId);
  const fallback = () => local(path, state).catch(() => ({ path: null, size: 0, offline: true }));
  const { signal, waitMs, minBytes, server } = options ?? {};
  if (signal?.aborted) return fallback();
  // Capture before queueing, not after the previous transfer has finished.
  const endpoint = server === undefined ? enabledServer(ref.serverId).catch(() => null) : Promise.resolve(server);
  const deadline = waitMs === undefined ? undefined : Date.now() + waitMs;
  const initialFlight = activeFlights.get(path);

  const awaitFlight = async (flight: MirrorFlight): Promise<{ timedOut: boolean; result?: MirrorResult }> => {
    flight.waiters++;
    let abortedHere = false;
    let released = false;
    const release = (abortFlight: boolean) => {
      if (released) return;
      released = true;
      flight.waiters--;
      if (abortFlight && flight.waiters <= 0) flight.controller.abort();
    };
    const onAbort = () => {
      abortedHere = true;
      release(true);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    try {
      if (deadline === undefined) {
        const result = await flight.promise;
        return { timedOut: false, result };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { timedOut: true };
      const outcome = await Promise.race([
        flight.promise.then(result => ({ timedOut: false as const, result })),
        new Promise<{ timedOut: true }>(resolve => {
          timer = setTimeout(() => resolve({ timedOut: true }), remaining);
        }),
      ]);
      return outcome;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      // Do not abort a flight on waitMs timeout: the serialized transfer finishes
      // in the background so subsequent reads observe the updated mirror.
      release(abortedHere);
    }
  };

  for (let pass = 0; pass < 2; pass++) {
    if (signal?.aborted) return fallback();
    let flight = activeFlights.get(path);
    const isFresh = !flight || flight !== initialFlight;
    if (!flight) {
      const controller = new AbortController();
      const created: MirrorFlight = {
        controller,
        waiters: 0,
        promise: Promise.resolve({ path: null, size: 0, offline: true }),
      };
      created.promise = download(ref, path, state, controller.signal, endpoint, minBytes)
        .catch(fallback)
        .finally(() => {
          if (activeFlights.get(path) === created) activeFlights.delete(path);
        });
      activeFlights.set(path, created);
      flight = created;
    }
    const outcome = await awaitFlight(flight);
    if (outcome.timedOut || signal?.aborted) return fallback();
    const result = outcome.result!;
    if (isFresh || (!result.offline && minBytes !== undefined && result.size >= minBytes)) return result;
  }
  return fallback();
}
