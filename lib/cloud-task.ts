import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { honorControllerOptions, loadHonorController, readServers } from "./cloud-servers";
import { samePath } from "./paths";
import { readRegularFileText } from "./regular-file";

const taskId = /^[a-f0-9]{16}$/;
const serverId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const sha = /^[a-f0-9]{40}$/;
const repoName = /^(?=[a-z0-9-]{1,39}\/)[a-z0-9]+(?:-[a-z0-9]+)*\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i;
const host = "honor-dev";
const workspaceRoot = () => resolve(getAgentDir(), "cloud-workspaces");
const bindingRoot = () => resolve(getAgentDir(), "pi-web", "cloud-tasks");

type CreateInput = { serverId: string; repo: string; base: string; runtime: "debian" };
type Task = CreateInput & { task: string; paused: boolean };
type Binding = Task & { sshHost: typeof host; snapshot: string; github_sha: string; pending: boolean };
type ExecResult = { stdout: string; stderr: string; exitCode: number };
type Action = "pause" | "resume" | "export";
type Request = { action: "create"; input: CreateInput }
  | { action: Action | "exec"; binding: Binding; command?: string };

function checkTask(task: string) {
  if (typeof task !== "string" || !taskId.test(task)) throw new Error("Invalid cloud task ID");
}

export function cloudTaskCwd(task: string): string {
  checkTask(task);
  return join(workspaceRoot(), task);
}

function workspacePathKey(path: string) {
  return process.platform === "win32" ? path.replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i, "\\\\")
    .replace(/^[\\/]{2}[?.][\\/]/, "") : path;
}

export function cloudTaskForCwd(cwd: string): string | undefined {
  const windows = process.platform === "win32";
  // Recognize Win32 namespace spellings without ever following a link or
  // probing the disk. A removed placeholder is still reserved.
  const root = workspacePathKey(workspaceRoot());
  const path = workspacePathKey(cwd);
  const anchor = parse(path).root;
  const parts = path.slice(anchor.length).split(windows ? /[\\/]+/ : /\/+/).filter(Boolean);
  let prefix = resolve(anchor || ".");
  for (let i = 0; i <= parts.length; i++) {
    if (samePath(prefix, root)) {
      const task = windows ? parts[i]?.toLowerCase() : parts[i];
      if (!isAbsolute(path) || i !== parts.length - 1 || !task || !taskId.test(task)) {
        throw new Error("Invalid reserved cloud workspace path");
      }
      return task;
    }
    if (i < parts.length) {
      const part = parts[i];
      // A trailing dot/space or NTFS stream is not an escape from the reserved
      // root. Keep the original leaf for validating the task ID itself.
      prefix = resolve(prefix, windows && part !== ".."
        ? part.split(":", 1)[0].replace(/[ .]+$/, "") : part);
    }
  }
  return undefined;
}

function validSource(repo: unknown, base: unknown) {
  return typeof repo === "string" && repoName.test(repo) && !/\.git$/i.test(repo)
    && typeof base === "string" && base.length > 0 && Buffer.byteLength(base) <= 255
    && base !== "HEAD" && base !== "@" && !base.startsWith("-") && !base.endsWith(".")
    && !/[\p{Cc} ~^:?*\[\\]|\.\.|@\{/u.test(base)
    && base.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock"));
}

// The profile path is host configuration. Never follow a link below it when
// opening a binding or creating a placeholder; neither is a project file.
function directory(path: string, create: boolean) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  if (!lstatSync(path).isDirectory()) throw new Error("Invalid cloud task storage directory");
}

function bindings(create = false) {
  if (create) mkdirSync(getAgentDir(), { recursive: true, mode: 0o700 });
  directory(join(getAgentDir(), "pi-web"), create);
  const root = bindingRoot();
  directory(root, create);
  return root;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid cloud task data");
  return value as Record<string, unknown>;
}

function readBinding(task: string): Binding {
  checkTask(task);
  try {
    const path = join(bindings(), `${task}.json`);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error();
    const data = object(JSON.parse(readRegularFileText(path, 4096) ?? ""));
    if (Object.keys(data).length !== 10 || data.task !== task || data.sshHost !== host
      || data.runtime !== "debian" || typeof data.serverId !== "string" || !serverId.test(data.serverId)
      || !validSource(data.repo, data.base) || typeof data.paused !== "boolean" || typeof data.pending !== "boolean"
      || typeof data.snapshot !== "string" || !sha.test(data.snapshot)
      || typeof data.github_sha !== "string" || !sha.test(data.github_sha)) throw new Error();
    return data as Binding;
  } catch {
    throw new Error("Unknown or invalid cloud task binding");
  }
}

async function requireServer(id: string) {
  const { servers } = await readServers().catch(() => { throw new Error("Cloud server settings unavailable"); });
  const server = servers.find(s => s.id === id);
  if (server?.transport === "usb") throw new Error("USB servers require the independent Worker");
  if (!server?.enabled || server.sshHost !== host) throw new Error("Cloud tasks require an enabled honor-dev server");
}

function placeholder(task: string): string {
  const cwd = cloudTaskCwd(task);
  directory(workspaceRoot(), true);
  directory(cwd, true);
  if (readdirSync(cwd).length !== 0) throw new Error("Cloud workspace placeholder is not empty");
  return cwd;
}

// This code runs in isolated Python on Windows, not in a shell or a project
// cwd. Keep the installed app independent of the external controller source:
// its path is passed as data, and only Python opens it at runtime.
const bridge = loadHonorController + String.raw`
import json, os, re, stat, tempfile

class Refused(Exception):
    pass

def require(ok):
    if not ok:
        raise Refused('binding')

def regular(path):
    s = path.lstat()
    return (stat.S_ISREG(s.st_mode) and s.st_nlink == 1
            and not getattr(s, 'st_file_attributes', 0) & 0x400)

def real_dir(path):
    s = path.lstat()
    return stat.S_ISDIR(s.st_mode) and not getattr(s, 'st_file_attributes', 0) & 0x400

def save(binding, new=False):
    target = root / (binding['task'] + '.json')
    t = tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=root, delete=False)
    path = Path(t.name)
    try:
        with t:
            json.dump(binding, t)
            t.flush()
            os.fsync(t.fileno())
        if new:
            os.link(path, target)  # Publish once without replacing any existing binding.
        else:
            path.replace(target)
    finally:
        path.unlink(missing_ok=True)

def checked_baseline(task, binding):
    store = cloud.check_id(task)
    require(real_dir(store.parent.parent) and real_dir(store.parent) and real_dir(store))
    require(regular(store / 'base.json'))
    lock = store / 'owner.lock'
    if os.path.lexists(lock):
        require(regular(lock))
    saved = cloud.record(task)
    require(all(saved.get(k) == binding[k] for k in ('repo', 'base', 'runtime', 'snapshot', 'github_sha')))

def create(params):
    try:
        created = cloud.create(repo=params['repo'], base=params['base'], runtime='debian')
    except RuntimeError as exc:
        # The controller records the baseline before it starts an SSH write.
        # Recover only the ID from its explicit uncertain-create diagnostic;
        # never forward the controller/SSH/gh exception or retry the create.
        match = re.match(r'^任务 ([a-f0-9]{16}) 创建未确认，请先检查状态：', str(exc))
        if not match:
            raise
        task = match[1]
        persist_create(task, params, None)
        return dict(error='create-unconfirmed', task=task)
    task = created['id']
    require(re.fullmatch(r'[a-f0-9]{16}', task))
    persist_create(task, params, created)
    return dict(task=task)

def persist_create(task, params, created):
    store = cloud.check_id(task)
    require(real_dir(store.parent.parent) and real_dir(store.parent) and real_dir(store))
    require(regular(store / 'base.json'))
    saved = cloud.record(task)
    require(all(saved.get(k) == params[k] for k in ('repo', 'base', 'runtime')))
    require(all(re.fullmatch(r'[a-f0-9]{40}', saved[k]) for k in ('snapshot', 'github_sha')))
    binding = dict(params, task=task, sshHost='honor-dev', snapshot=saved['snapshot'],
                   github_sha=saved['github_sha'], paused=False, pending=created is None)
    checked_baseline(task, binding)
    if created is not None:
        require(created.get('id') == task and created.get('branch') == 'pi/' + task
                and created.get('repository') == binding['repo'] and created.get('runtime') == 'debian'
                and created.get('base_sha') == binding['snapshot'] and created.get('state') == 'running')
    save(binding, new=True)

# cloud.worker('exec') merges errors into exceptions and discards successful
# stderr. Use its same transport and worker with a fixed remote adapter that
# drains both streams and returns the worker's exit status (even 255) as data.
exec_wrapper = '''
import json, subprocess, sys, threading
p = subprocess.Popen([sys.executable, '-B', sys.argv[1], 'exec', sys.argv[2]],
                     stdout=subprocess.PIPE, stderr=subprocess.PIPE)
chunks, truncated = [bytearray(), bytearray()], [False, False]

def drain(i, stream):
    with stream:
        while data := stream.read(16384):
            remaining = 65536 - len(chunks[i])
            chunks[i].extend(data[:remaining])
            truncated[i] |= len(data) > remaining

stderr = threading.Thread(target=drain, args=(1, p.stderr))
stderr.start()
drain(0, p.stdout)
stderr.join()
code = p.wait()
output = [data.decode('utf-8', 'replace') + ('\\n[truncated]' if cut else '')
          for data, cut in zip(chunks, truncated)]
print(json.dumps(dict(stdout=output[0], stderr=output[1], exitCode=code if code >= 0 else 128-code)))
'''

def patch(task, saved):
    result = cloud.export_patch(task)
    require(result.get('id') == task)
    if result.get('changes') is False:
        return dict(id=task, changes=False)
    digest = result.get('sha256', '')
    require(re.fullmatch(r'[a-f0-9]{64}', digest) is not None)
    target = cloud.check_id(task) / (digest + '.patch')
    require(Path(result['patch']) == target and regular(target))
    return dict(id=task, changes=True, patch=str(target), bytes=target.stat().st_size, sha256=digest,
                repo=saved['repo'], base=saved['base'], github_sha=saved['github_sha'],
                snapshot=saved['snapshot'], runtime='debian')

def check_cancelled():
    # Node keeps stdin open for exec, closing it on abort. Peek without
    # blocking: once the SSH command is sent, there is no safe local kill.
    import ctypes, msvcrt
    handle = ctypes.c_void_p(msvcrt.get_osfhandle(sys.stdin.fileno()))
    if not ctypes.windll.kernel32.PeekNamedPipe(handle, None, 0, None, None, None):
        raise Refused('aborted')

def operate(request):
    binding = request['binding']
    task, action = binding['task'], request['action']
    require(re.fullmatch(r'[a-f0-9]{16}', task) and binding['sshHost'] == 'honor-dev'
            and binding['runtime'] == 'debian')
    if action == 'exec':
        check_cancelled()
    checked_baseline(task, binding)
    from contextlib import ExitStack
    with ExitStack() as stack:
        try:
            stack.enter_context(cloud.lease(task))
        except RuntimeError:
            raise Refused('busy') from None
        # Read again under the controller's native lock: a second desktop
        # process may have confirmed pause/resume since the Node read.
        path = root / (task + '.json')
        require(regular(path))
        current = json.loads(path.read_text(encoding='utf-8'))
        require({k: v for k, v in current.items() if k not in ('paused', 'pending')}
                == {k: v for k, v in binding.items() if k not in ('paused', 'pending')})
        checked_baseline(task, current)
        if current['pending'] and action != 'resume':
            raise Refused('pending')
        info = cloud.verify_binding(task)
        require(info.get('id') == task and info.get('runtime') == 'debian'
                and info.get('branch') == 'pi/' + task and info.get('repository') == current['repo']
                and info.get('base_sha') == current['snapshot'] and info.get('state') in ('running', 'paused'))
        if action == 'exec':
            if info['state'] != 'running':
                raise Refused('paused')
            check_cancelled()
            ssh_command = cloud.ssh_command

            def checked_ssh_command():
                argv = ssh_command()  # ADB address discovery may block here.
                check_cancelled()    # Last check before the controller spawns SSH.
                return argv

            cloud.ssh_command = checked_ssh_command
            return json.loads(cloud.remote('python3', '-IBS', '-c', exec_wrapper, cloud.WORKER, task,
                                          data=request['command'].encode('utf-8'), timeout=240))
        if action == 'export':
            return patch(task, current)
        require(action in ('pause', 'resume'))
        state = 'paused' if action == 'pause' else 'running'
        result = json.loads(cloud.worker(action, task))
        require(result.get('id') == task and result.get('runtime') == 'debian' and result.get('state') == state)
        save(dict(current, paused=state == 'paused', pending=False))
        if action == 'pause':
            try:
                result['checkpoint'] = patch(task, current)
            except Exception:
                result['warning'] = 'Task paused, but the desktop checkpoint could not be saved.'
        return {k: result[k] for k in ('id', 'runtime', 'state', 'checkpoint', 'warning') if k in result}

try:
    controller = Path(sys.argv[1])
    root = Path(sys.argv[2])
    require(controller.is_absolute() and real_dir(root.parent) and real_dir(root))
    cloud = load_cloud(controller)
    request = json.loads(sys.stdin.readline())
    result = create(request['input']) if request['action'] == 'create' else operate(request)
except Refused as exc:
    result = dict(error=str(exc))
except Exception:
    result = dict(error='unconfirmed')
print(json.dumps(result))
`;

declare global {
  var __piCloudTaskExecQueues: Map<string, Array<() => void>> | undefined;
}

// Tracks this server process's running/queued exec work, not remote liveness.
export function cloudTaskExecuting(task: string): boolean {
  return globalThis.__piCloudTaskExecQueues?.has(task) ?? false;
}

function abortError() {
  return new DOMException("Cloud command aborted", "AbortError");
}

function runController(request: Request, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const { controller, env } = honorControllerOptions();
  return new Promise((resolve, reject) => {
    const abort = () => child.stdin?.end();
    const unconfirmed = () => new Error("Cloud operation not confirmed; check the existing task before retrying");
    const child = execFile("python", ["-IBS", "-X", "utf8", "-c", bridge, controller, bindingRoot()], {
      cwd: homedir(), env, windowsHide: true, maxBuffer: 1024 * 1024,
      timeout: request.action === "create" ? 20 * 60_000 : 8 * 60_000,
    }, (error, stdout) => {
      // Even after caller abort, settle the bridge promise only here. The
      // FIFO must not advance while this controller could still own its lease.
      signal?.removeEventListener("abort", abort);
      if (error) { reject(unconfirmed()); return; }
      try {
        const result = object(JSON.parse(stdout));
        switch (result.error) {
          case undefined: resolve(result); return;
          case "aborted": throw abortError();
          case "binding": throw new Error("Cloud task binding does not match the controller");
          case "busy": throw new Error("Cloud task is busy");
          case "paused": throw new Error("Cloud task is paused; resume it first");
          case "pending": throw new Error("Cloud task creation is unconfirmed; resume it explicitly");
          case "create-unconfirmed": {
            if (typeof result.task !== "string" || !taskId.test(result.task)) throw unconfirmed();
            throw Object.assign(new Error(`Cloud task ${result.task} creation not confirmed; check it before resuming`),
              { task: result.task });
          }
          default: throw unconfirmed();
        }
      } catch (failure) {
        reject(failure instanceof SyntaxError ? unconfirmed() : failure);
      }
    });
    const line = JSON.stringify(request) + "\n";
    child.stdin?.on("error", () => { /* The callback handles a stopped controller. */ });
    if (request.action === "exec") {
      child.stdin?.write(line, "utf8");
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    } else {
      child.stdin?.end(line, "utf8");
    }
  });
}

export async function createCloudTask(input: CreateInput): Promise<{ task: string; cwd: string }> {
  const { serverId: id, repo, base, runtime } = input ?? {};
  if (typeof id !== "string" || !serverId.test(id) || runtime !== "debian" || !validSource(repo, base)
    || Object.keys(input).length !== 4 || !["serverId", "repo", "base", "runtime"].every(key => Object.hasOwn(input, key))) {
    throw new Error("Invalid Debian cloud task request");
  }
  await requireServer(id);
  bindings(true);
  directory(workspaceRoot(), true);
  const { task } = await runController({ action: "create", input: { serverId: id, repo, base, runtime } });
  if (typeof task !== "string") throw new Error("Invalid cloud task data");
  const saved = readBinding(task);
  if (saved.serverId !== id || saved.repo !== repo || saved.base !== base || saved.pending) {
    throw new Error("Invalid created cloud task binding");
  }
  try {
    return { task, cwd: placeholder(task) };
  } catch {
    throw Object.assign(new Error(`Cloud task ${task} was created but its local placeholder is unavailable`), { task });
  }
}

export async function getCloudTask(task: string): Promise<Task> {
  const { repo, base, serverId, runtime, paused } = readBinding(task);
  return { task, repo, base, serverId, runtime, paused };
}

function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError();
}

export async function execCloudTask(task: string, command: string, signal?: AbortSignal): Promise<ExecResult> {
  checkAbort(signal);
  if (typeof command !== "string" || !command.trim() || command.includes("\0") || Buffer.byteLength(command) > 100_000) {
    throw new Error("Invalid cloud command");
  }
  const binding = readBinding(task);
  // SDK tool sequencing is per AgentSession. Serialize at the shared bridge
  // entry point, across sessions and hot reloads, but never across tasks.
  const queues = globalThis.__piCloudTaskExecQueues ??= new Map();
  const queue = queues.get(task) ?? [];
  queues.set(task, queue);
  return new Promise<ExecResult>((resolve, reject) => {
    function abort() {
      const index = queue.indexOf(start);
      if (index > 0) queue.splice(index, 1);
      // The head keeps its slot even if the caller stops waiting.
      reject(abortError());
    }

    async function start() {
      try {
        checkAbort(signal);
        // Check host settings at dispatch, not just when the tool was queued.
        await requireServer(binding.serverId);
        checkAbort(signal);
        const { stdout, stderr, exitCode } = await runController({ action: "exec", binding, command }, signal);
        if (typeof stdout !== "string" || typeof stderr !== "string" || typeof exitCode !== "number"
          || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) throw new Error("Invalid cloud command result");
        resolve({ stdout, stderr, exitCode });
      } catch (error) {
        reject(error);
      } finally {
        signal?.removeEventListener("abort", abort);
        queue.shift();
        if (queue.length) queueMicrotask(queue[0]);
        else queues.delete(task);
      }
    }

    queue.push(start);
    signal?.addEventListener("abort", abort, { once: true });
    if (queue.length === 1) void start();
  });
}

export async function cloudTaskAction(task: string, action: Action): Promise<unknown> {
  if (action !== "pause" && action !== "resume" && action !== "export") throw new Error("Invalid cloud task action");
  const binding = readBinding(task);
  await requireServer(binding.serverId);
  const result = await runController({ action, binding });
  if (action === "resume") {
    try { placeholder(task); }
    catch {
      throw Object.assign(new Error(`Cloud task ${task} was resumed but its local placeholder is unavailable`), { task });
    }
  }
  return result;
}
