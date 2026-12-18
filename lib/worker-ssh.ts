import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isSha256, isUuid, MAX_FILE_BYTES, relativeDeliveryPath } from "./cloud-delivery.ts";

const actions = new Set(["install", "probe", "authStart", "authFinish", "authStatus", "list", "start", "send", "status", "stop", "diff", "pr", "prStatus", "merge"]);
const taskActions = new Set(["start", "send", "status", "stop", "diff", "pr", "prStatus", "merge"]);

type ReadRequest = { action: "deliveryRead"; id: string; deliveryId: string; path: string; offset: number };
export type WorkerRequest = { action: string; id?: string; cursor?: string; serverId?: string; deliveryId?: string; path?: string; offset?: number };

export function validWorkerRequest(data: unknown): data is WorkerRequest {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const { action, id, deliveryId, path, offset, cursor } = data as WorkerRequest;
  if (action === "deliveries") return isUuid(id) && (cursor === undefined || typeof cursor === "string" && !!cursor);
  if (action === "deliveryRead") return isUuid(id) && isUuid(deliveryId) && !!relativeDeliveryPath(path)
    && typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0;
  return typeof action === "string" && actions.has(action) && (!taskActions.has(action) || isUuid(id));
}

const files = ["package.json", "package-lock.json", "main.mjs", "bridge.mjs", "tasks.mjs", "run.mjs", "git.mjs", "auth.mjs", "deliver.mjs"];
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

// Only a previously saved SSH alias and a validated UUID can reach argv. OAuth
// callbacks, prompt text and source always use the encrypted stdin channel.
function sshOptions(host: string, data: WorkerRequest) {
  if (!validWorkerRequest(data) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(host)) throw Error("Invalid worker request");
  const command = data.action === "install" ? deploy : data.action === "probe" ? probe : taskActions.has(data.action)
    ? `umask 077; cd ${dir} || exit 1; ${entry}; exec flock -o -w 5 ${data.id}.lock node "$entry"` : rpc;
  const args = ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=8",
    "-oForwardAgent=no", "-oForwardX11=no", "-oClearAllForwardings=yes", "-oPermitLocalCommand=no",
    "-oRemoteCommand=none", "-oControlMaster=no", "-oControlPath=none", host, command];
  const env = Object.fromEntries(Object.keys(process.env)
    .filter(key => /^(PATH|HOME|USERPROFILE|SYSTEMROOT|WINDIR|TEMP|TMP|APPDATA|LOCALAPPDATA|PROGRAMDATA|SSH_AUTH_SOCK)$/i.test(key))
    .map(key => [key, process.env[key]])) as NodeJS.ProcessEnv;
  return { args, options: { windowsHide: true, cwd: homedir(), env } };
}

export async function workerSSH(host: string, data: WorkerRequest, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const { args, options } = sshOptions(host, data);
  if (data.action === "deliveryRead") throw Error("Binary worker request");
  const install = data.action === "install";
  const input = install ? await installer() : JSON.stringify(data);
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile("ssh", args, {
      ...options, timeout: install ? 300000 : 60000, maxBuffer: 4194304, signal,
    }, (error, output) => error ? reject(Error("Worker SSH request failed")) : resolve(output));
    child.stdin?.on("error", () => { /* execFile reports early exit */ });
    child.stdin?.end(input);
  });
  if (install) return workerSSH(host, { action: "probe" }, signal);
  const result = JSON.parse(stdout);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw Error("Invalid worker response");
  return result;
}

export class WorkerFrameMismatch extends Error {}

// Only the first line is text. Keep backpressure all the way to SSH and wait
// for both the file write and the process exit (either can fail independently).
export async function workerReadStream(host: string, req: ReadRequest, sink: Writable, {
  size, sha256, signal, idleMs = 60_000, spawn: start = spawn,
}: { size: number; sha256: string; signal?: AbortSignal; idleMs?: number; spawn?: typeof spawn }) {
  const { args, options } = sshOptions(host, req);
  if (req.action !== "deliveryRead" || signal?.aborted) {
    sink.destroy();
    throw Error("Invalid or cancelled worker read");
  }
  const child = start("ssh", args, options);
  child.stderr.resume();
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
      if (code !== 0) throw Error("Worker exited");
    });
    child.stdin.on("error", () => stop.abort());
    child.stdin.end(JSON.stringify(req));
    await Promise.all([closed, pipeline(child.stdout, payload, sink, { signal: cancel })]);
  } catch (error) {
    stop.abort();
    child.kill();
    if (error instanceof WorkerFrameMismatch) throw error;
    throw Error("Worker file transfer failed");
  } finally {
    clearTimeout(timer);
  }
}
