import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const actions = new Set(["install", "probe", "authStart", "authFinish", "authStatus", "list", "start", "send", "status", "stop", "diff", "pr", "prStatus", "merge"]);
const taskActions = new Set(["start", "send", "status", "stop", "diff", "pr", "prStatus", "merge"]);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export type WorkerRequest = { action: string; id?: string; serverId?: string };

export function validWorkerRequest(data: unknown): data is WorkerRequest {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const { action, id } = data as WorkerRequest;
  return typeof action === "string" && actions.has(action) && (!taskActions.has(action) || (typeof id === "string" && uuid.test(id)));
}

const files = ["package.json", "package-lock.json", "main.mjs", "bridge.mjs", "tasks.mjs", "run.mjs", "git.mjs", "auth.mjs"];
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
export async function workerSSH(host: string, data: WorkerRequest, signal?: AbortSignal): Promise<Record<string, unknown>> {
  if (!validWorkerRequest(data) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(host)) throw Error("Invalid worker request");
  const install = data.action === "install";
  const command = install ? deploy : data.action === "probe" ? probe : taskActions.has(data.action)
    ? `umask 077; cd ${dir} || exit 1; ${entry}; exec flock -o -w 5 ${data.id}.lock node "$entry"` : rpc;
  const input = install ? await installer() : JSON.stringify(data);
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile("ssh", ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=8",
      "-oForwardAgent=no", "-oForwardX11=no", "-oClearAllForwardings=yes", "-oPermitLocalCommand=no",
      "-oRemoteCommand=none", "-oControlMaster=no", "-oControlPath=none", host, command], {
      windowsHide: true, cwd: homedir(), timeout: install ? 300000 : 60000, maxBuffer: 4194304, signal,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|HOME|USERPROFILE|SYSTEMROOT|WINDIR|TEMP|TMP|APPDATA|LOCALAPPDATA|SSH_AUTH_SOCK)$/i.test(key))) as NodeJS.ProcessEnv,
    }, (error, output) => error ? reject(Error("Worker SSH request failed")) : resolve(output));
    child.stdin?.on("error", () => { /* execFile reports early exit */ });
    child.stdin?.end(input);
  });
  if (install) return workerSSH(host, { action: "probe" }, signal);
  const result = JSON.parse(stdout);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw Error("Invalid worker response");
  return result;
}
