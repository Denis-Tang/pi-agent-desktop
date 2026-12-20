import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { cloudTaskAction, cloudTaskCwd, cloudTaskExecuting, cloudTaskForCwd, createCloudTask, execCloudTask, getCloudTask } =
  await createJiti(import.meta.url).import("./cloud-task.ts");
const serverId = "00000000-0000-4000-8000-000000000001";
const input = { serverId, repo: "Owner/project", base: "feature/测试", runtime: "debian" };
const task = "0123456789abcdef";
const snapshot = "a".repeat(40), githubSha = "b".repeat(40);
const windows = process.platform === "win32";

const fake = String.raw`
from contextlib import contextmanager
import hashlib, json, msvcrt, os, subprocess, sys, time
from pathlib import Path

HOME = Path(os.environ['LOCALAPPDATA'])
STORE = HOME / 'HonorCloud' / 'tasks'
WORKER = str(Path(__file__).with_name('worker.py'))
SSH = ['ssh', '-T', '-oForwardAgent=no', '-oClearAllForwardings=yes', '-oStrictHostKeyChecking=yes']

assert not set(os.environ) & {'PI_WEB_PASSWORD', 'pi_desktop_api_token', 'GH_TOKEN', 'OPENAI_API_KEY',
                             'SSH_AUTH_SOCK', 'GIT_CONFIG_COUNT', 'PYTHONPATH', 'HTTPS_PROXY', 'NODE_ENV',
                             'PI_CODING_AGENT_DIR', 'PI_WEB_CLOUD_CONTROLLER'}
assert os.environ['GH_PROMPT_DISABLED'] == '1'
assert '-oControlPath=none' not in SSH  # Options are installed by the bridge after import.

def mode():
    p = HOME / 'mode'
    return p.read_text() if p.exists() else ''

def log(s):
    with (HOME / 'trace').open('a', encoding='utf-8') as fd:
        print(s, file=fd)

def check_id(task):
    return STORE / task

def record(task):
    return json.loads((check_id(task) / 'base.json').read_text(encoding='utf-8'))

def state(task):
    return check_id(task) / 'state'

def create(repo, base, runtime):
    assert runtime == 'debian'
    log('create')
    index = sum(line == 'create' for line in (HOME / 'trace').read_text().splitlines())
    task = '0123456789abcdef' if index == 1 else f'{index:016x}'
    check_id(task).mkdir(parents=True)
    saved = dict(repo=repo, base=base, runtime=runtime, snapshot='a'*40, github_sha='b'*40)
    (check_id(task) / 'base.json').write_text(json.dumps(saved), encoding='utf-8')
    state(task).write_text('running')
    if mode() == 'uncertain':
        raise RuntimeError(f'任务 {task} 创建未确认，请先检查状态：private-cli-diagnostic')
    return verify_binding(task)

@contextmanager
def lease(task):
    with (check_id(task) / 'owner.lock').open('a+b') as fd:
        fd.seek(0)
        try:
            msvcrt.locking(fd.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            raise RuntimeError('busy')
        yield

def verify_binding(task):
    log('inspect ' + task)
    if mode() == 'offline':
        raise RuntimeError('private-cli-diagnostic')
    if mode() == 'mismatched':
        raise RuntimeError('worktree mismatch')
    assert '-oControlPath=none' in SSH and '-oGSSAPIDelegateCredentials=no' in SSH
    saved = record(task)
    return dict(id=task, repository=saved['repo'], state=state(task).read_text(),
                branch='pi/' + task, base_sha='c'*40 if mode() == 'wrong-sha' else saved['snapshot'],
                runtime=saved['runtime'])

def ssh_command():
    if mode() == 'hold-discovery':
        (HOME / 'discovering').touch()
        for _ in range(250):
            if (HOME / 'release-discovery').exists():
                break
            time.sleep(.02)
    return SSH + ['honor-dev']

def remote(*args, data, timeout):
    ssh_command()
    assert args[:3] == ('python3', '-IBS', '-c') and args[4] == WORKER and len(args) == 6
    task = args[5]
    log('exec ' + task)
    result = subprocess.run([sys.executable, *args[1:]], input=data,
                            capture_output=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(result.stderr.decode())
    return result.stdout

def worker(action, task):
    assert action in ('pause', 'resume')
    log(action + ' ' + task)
    new = 'paused' if action == 'pause' else 'running'
    state(task).write_text(new)
    return json.dumps(dict(id=task, runtime='debian', state=new))

def export_patch(task):
    log('export ' + task)
    if mode() == 'no-changes':
        return dict(id=task, changes=False)
    if mode() == 'checkpoint-failure':
        raise RuntimeError('private-cli-diagnostic')
    data = b'example patch\n'
    digest = hashlib.sha256(data).hexdigest()
    path = check_id(task) / (digest + '.patch')
    path.write_bytes(data)
    return dict(id=task, patch=str(path), sha256=digest, bytes=len(data), **record(task))
`;

const worker = String.raw`
import os, sys, time
from pathlib import Path
assert sys.argv[1] == 'exec' and len(sys.argv) == 3
home = Path(os.environ['LOCALAPPDATA'])
command = sys.stdin.buffer.read()
if command == b'node-fixture':
    print('answer from the fixture worker')
    sys.exit(0)
if command == b'hold':
    (home / 'started').touch()
    for _ in range(500):
        if (home / 'release').exists():
            break
        time.sleep(.02)
    (home / 'finished').touch()
    sys.exit(0)
if command.startswith(b'queued:'):
    with (home / ('order-' + sys.argv[2])).open('ab') as stream:
        stream.write(command + b'\n')
    sys.stdout.buffer.write(command)
    sys.exit(0)
if command == b'large':
    sys.stdout.buffer.write(b'X'*80000)
    sys.stderr.buffer.write(b'Y'*80000)
    sys.exit(42)
sys.stdout.buffer.write(command)
sys.stderr.buffer.write(b'worker stderr')
sys.exit(255)
`;

function fixture(t) {
  const previous = process.env;
  const root = mkdtempSync(join(tmpdir(), "pi-cloud-task-"));
  const agentDir = join(root, "Agent Profile");
  const controller = join(root, "控制器.py");
  const settings = join(agentDir, "pi-web", "cloud-servers.json");
  const baseline = id => join(root, "HonorCloud", "tasks", id);
  const binding = id => join(agentDir, "pi-web", "cloud-tasks", `${id}.json`);
  process.env = {
    ...Object.fromEntries(["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE"]
      .flatMap(name => previous[name] === undefined ? [] : [[name, previous[name]]])),
    LOCALAPPDATA: root, PI_CODING_AGENT_DIR: agentDir, PI_WEB_CLOUD_CONTROLLER: controller,
    PI_WEB_PASSWORD: "fake-web-password", pi_desktop_api_token: "fake-desktop-token",
    SSH_AUTH_SOCK: "fake-agent-socket", GH_TOKEN: "fake-gh-token", OPENAI_API_KEY: "fake-provider-key",
    PYTHONPATH: "fake-pythonpath", GIT_CONFIG_COUNT: "1", HTTPS_PROXY: "fake-proxy", NODE_ENV: "production",
  };
  t.after(() => {
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(agentDir, "pi-web"), { recursive: true });
  const server = (sshHost = "honor-dev", enabled = true, extra = {}) => writeFileSync(settings, JSON.stringify({
    revision: "00000000-0000-4000-8000-000000000002", servers: [{ id: serverId, name: "Test", sshHost, enabled, ...extra }],
  }));
  server();
  writeFileSync(controller, fake);
  writeFileSync(join(root, "worker.py"), worker);
  return {
    root, agentDir, baseline, binding, server,
    mode: value => writeFileSync(join(root, "mode"), value),
    trace: () => existsSync(join(root, "trace")) ? readFileSync(join(root, "trace"), "utf8").trim().split(/\r?\n/) : [],
  };
}

async function until(condition) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("fake worker did not reach the expected state");
}

test("cloud cwd is lexical, reserves invalid paths and never opens its placeholder", async t => {
  const { agentDir } = fixture(t);
  const cwd = cloudTaskCwd(task);
  const root = join(agentDir, "cloud-workspaces");
  assert.equal(cwd, join(root, task));
  assert.equal(existsSync(root), false);
  assert.equal(cloudTaskForCwd(cwd), task);
  assert.equal(cloudTaskForCwd(cwd + (windows ? "\\" : "/")), task);
  assert.equal(cloudTaskForCwd(join(agentDir, "cloud-workspaces2", task)), undefined);
  for (const path of [root, `${root}/not-a-task`, `${cwd}/child`, `${cwd}/.`, `${root}/../other`, `${root}/./${task}`, `${cwd}:stream`]) {
    assert.throws(() => cloudTaskForCwd(path), /reserved cloud workspace/);
  }
  if (windows) {
    assert.equal(cloudTaskForCwd(cwd.toUpperCase().replaceAll("\\", "/")), task);
    assert.equal(cloudTaskForCwd(`\\\\?\\${cwd}`), task);
    assert.throws(() => cloudTaskForCwd(`${root}. /bad`), /reserved cloud workspace/);
    assert.throws(() => cloudTaskForCwd(`${root}::$INDEX_ALLOCATION/bad`), /reserved cloud workspace/);
  }
  for (const invalid of ["../", "ffffffffffffffff/child", "f".repeat(17), "f".repeat(15), "f".repeat(16) + "\n"]) {
    assert.throws(() => cloudTaskCwd(invalid), /Invalid cloud task ID/);
  }
  await assert.rejects(getCloudTask(task), /Unknown or invalid/);
});

test("invalid inputs, unbound tasks and disabled/other hosts never start the controller", async t => {
  const f = fixture(t);
  for (const delta of [
    { runtime: "docker" }, { serverId: "../../foo" }, { repo: "https://github.com/o/r" }, { repo: "o/r\n" },
    { base: "--branch" }, { base: "../base" }, { base: "main\n" }, { base: "refs//main" },
    { command: "extra" }, { base: "main\\bad" },
  ]) await assert.rejects(createCloudTask({ ...input, ...delta }), /Invalid Debian cloud task request/);
  await assert.rejects(execCloudTask(task, "echo test"), /Unknown or invalid cloud task binding/);
  await assert.rejects(cloudTaskAction(task, "delete"), /Invalid cloud task action/);
  await assert.rejects(cloudTaskAction("../", "resume"), /Invalid cloud task ID/);
  f.server("other-host");
  await assert.rejects(createCloudTask(input), /enabled honor-dev/);
  f.server("honor-dev", false);
  await assert.rejects(createCloudTask(input), /enabled honor-dev/);
  f.server("honor-dev", true, { transport: "usb", usb: { device: "a".repeat(64), port: 18022 } });
  await assert.rejects(createCloudTask(input), /independent Worker/);
  assert.deepEqual(f.trace(), []);
});

test("Windows bridge through a fake controller", { skip: !windows }, async t => {
  await t.test("create, isolate, exec, export, pause, and resume after process restart", async t => {
    const f = fixture(t);
    if (spawnSync("python", ["-IBS", "-c", "import msvcrt"], { cwd: homedir(), env: process.env }).status !== 0) {
      t.skip("Windows Python is not on PATH");
      return;
    }
    const created = await createCloudTask(input);
    assert.deepEqual(created, { task, cwd: cloudTaskCwd(task) });
    const second = await createCloudTask(input);
    assert.notEqual(second.task, task);
    assert.notEqual(second.cwd, created.cwd);
    assert.deepEqual(readdirSync(created.cwd), []);
    assert.deepEqual(readdirSync(second.cwd), []);
    assert.equal(existsSync(f.binding(task)), true);
    const command = "printf '控制 & ; $HOME %PI_WEB_PASSWORD%'\r\nexit 255";
    assert.deepEqual(await execCloudTask(task, command), {
      stdout: command, stderr: "worker stderr", exitCode: 255,
    });
    const large = await execCloudTask(task, "large");
    assert.deepEqual(large, { stdout: "X".repeat(65536) + "\n[truncated]", stderr: "Y".repeat(65536) + "\n[truncated]", exitCode: 42 });
    assert.deepEqual(await getCloudTask(task), { ...input, task, paused: false });
    const patch = await cloudTaskAction(task, "export");
    assert.deepEqual(Object.keys(patch).sort(), ["id", "changes", "patch", "bytes", "sha256", "repo", "base", "github_sha", "snapshot", "runtime"].sort());
    assert.equal(patch.patch, join(f.baseline(task), `${patch.sha256}.patch`));
    assert.equal(readFileSync(patch.patch, "utf8"), "example patch\n");
    assert.equal(patch.snapshot, snapshot);
    assert.equal(patch.github_sha, githubSha);
    assert.deepEqual(await cloudTaskAction(task, "pause"), { id: task, runtime: "debian", state: "paused", checkpoint: patch });
    await assert.rejects(execCloudTask(task, "do-not-run"), /paused/);
    assert.equal((await getCloudTask(second.task)).paused, false);
    f.mode("no-changes");
    assert.deepEqual(await cloudTaskAction(task, "export"), { id: task, changes: false });
    rmdirSync(created.cwd); // Only the known-empty test placeholder.
    assert.equal(cloudTaskForCwd(created.cwd), task);
    const recovered = JSON.parse(execFileSync(process.execPath, ["-e", `
      const { createJiti } = require('jiti');
      const m = createJiti(process.cwd() + '/fixture.mjs')('./lib/cloud-task.ts');
      (async () => console.log(JSON.stringify([await m.getCloudTask('${task}'),
        await m.cloudTaskAction('${task}', 'resume'), await m.getCloudTask('${task}') ])))()
        .catch(error => { console.error(error); process.exitCode = 1; });
    `], { env: process.env, encoding: "utf8", windowsHide: true, timeout: 30_000 }));
    assert.deepEqual(recovered, [{ ...input, task, paused: true }, { id: task, runtime: "debian", state: "running" }, { ...input, task, paused: false }]);
    assert.deepEqual(readdirSync(created.cwd), []);
    assert.equal(f.trace().filter(x => x === "create").length, 2);
  });

  await t.test("uncertain creation, disconnect and binding mismatches never create a replacement", async t => {
    const f = fixture(t);
    if (spawnSync("python", ["-IBS", "-c", "import msvcrt"], { cwd: homedir(), env: process.env }).status !== 0) {
      t.skip("Windows Python is not on PATH");
      return;
    }
    f.mode("uncertain");
    await assert.rejects(createCloudTask(input), error => error.task === task && !error.message.includes("private-cli"));
    const cwd = cloudTaskCwd(task);
    assert.equal(existsSync(cwd), false);
    assert.equal(cloudTaskForCwd(cwd), task);
    await assert.rejects(execCloudTask(task, "do-not-run"), /unconfirmed/);
    f.mode("offline");
    await assert.rejects(cloudTaskAction(task, "resume"), error => /not confirmed/.test(error.message) && !error.message.includes("private-cli"));
    assert.deepEqual(await getCloudTask(task), { ...input, task, paused: false });
    f.mode("mismatched");
    await assert.rejects(cloudTaskAction(task, "resume"), /not confirmed/);
    f.mode("wrong-sha");
    await assert.rejects(cloudTaskAction(task, "resume"), /binding does not match/);
    assert.equal(f.trace().includes(`resume ${task}`), false);
    f.mode("");
    await cloudTaskAction(task, "resume");
    f.mode("checkpoint-failure");
    const paused = await cloudTaskAction(task, "pause");
    assert.equal(paused.state, "paused");
    assert.match(paused.warning, /checkpoint could not be saved/);
    assert.doesNotMatch(JSON.stringify(paused), /private-cli/);
    assert.equal((await getCloudTask(task)).paused, true);
    const baseFile = join(f.baseline(task), "base.json");
    const base = JSON.parse(readFileSync(baseFile, "utf8"));
    writeFileSync(baseFile, JSON.stringify({ ...base, runtime: "docker" }));
    const before = f.trace();
    await assert.rejects(cloudTaskAction(task, "resume"), /binding does not match/);
    assert.deepEqual(f.trace(), before);
    f.server("other-host");
    await assert.rejects(cloudTaskAction(task, "resume"), /enabled honor-dev/);
    assert.equal(f.trace().filter(x => x === "create").length, 1);
    const copy = join(f.root, "binding-copy.json");
    linkSync(f.binding(task), copy);
    await assert.rejects(getCloudTask(task), /Unknown or invalid/);
  });

  await t.test("abort during endpoint discovery prevents dispatch and releases the lease", async t => {
    const f = fixture(t);
    if (spawnSync("python", ["-IBS", "-c", "import msvcrt"], { cwd: homedir(), env: process.env }).status !== 0) {
      t.skip("Windows Python is not on PATH");
      return;
    }
    await createCloudTask(input);
    f.mode("hold-discovery");
    const controller = new AbortController();
    const rejected = assert.rejects(execCloudTask(task, "do-not-dispatch", controller.signal), { name: "AbortError" });
    try {
      await until(() => existsSync(join(f.root, "discovering")));
      assert.equal(cloudTaskExecuting(task), true);
      controller.abort();
      await rejected;
      assert.equal(cloudTaskExecuting(task), true);
    } finally {
      controller.abort();
      writeFileSync(join(f.root, "release-discovery"), "");
      await until(() => !cloudTaskExecuting(task));
    }
    assert.equal(f.trace().includes(`exec ${task}`), false);
    assert.equal((await cloudTaskAction(task, "pause")).state, "paused");
  });

  await t.test("the FIFO survives an in-flight abort, drops cancelled waiters and does not serialize other tasks", async t => {
    const f = fixture(t);
    if (spawnSync("python", ["-IBS", "-c", "import msvcrt"], { cwd: homedir(), env: process.env }).status !== 0) {
      t.skip("Windows Python is not on PATH");
      return;
    }
    await createCloudTask(input);
    const other = await createCloudTask(input);
    const preAbort = AbortSignal.abort();
    await assert.rejects(execCloudTask(task, "hold", preAbort), { name: "AbortError" });
    assert.equal(f.trace().includes(`exec ${task}`), false);
    assert.equal(cloudTaskExecuting(task), false);
    const jiti = createJiti(import.meta.url, { moduleCache: false });
    const reloaded = await jiti.import("./cloud-task.ts");
    const { createCloudTools } = await jiti.import("./cloud-tools.ts");
    const bash = createCloudTools(task).find(tool => tool.name === "bash");
    assert.notEqual(reloaded.cloudTaskExecuting, cloudTaskExecuting);
    const controller = new AbortController();
    const running = execCloudTask(task, "hold", controller.signal);
    const rejected = assert.rejects(running, { name: "AbortError" });
    const release = join(f.root, "release");
    const order = join(f.root, `order-${task}`);
    let queued;
    try {
      await until(() => existsSync(join(f.root, "started")));
      assert.equal(reloaded.cloudTaskExecuting(task), true);
      controller.abort();
      await rejected;
      // Direct lifecycle operations still contend on the native controller lock.
      await assert.rejects(cloudTaskAction(task, "pause"), /busy/);
      const waiting = new AbortController();
      const first = reloaded.execCloudTask(task, "queued:first");
      const cancelled = assert.rejects(execCloudTask(task, "queued:cancelled", waiting.signal), { name: "AbortError" });
      const timedOut = assert.rejects(bash.execute("deadline", { command: "queued:timed-out", timeout: 1 }), { name: "TimeoutError" });
      const last = execCloudTask(task, "queued:last");
      queued = Promise.allSettled([first, last]);
      waiting.abort();
      await Promise.all([cancelled, timedOut]);
      assert.equal((await execCloudTask(other.task, "isolated")).stdout, "isolated");
      assert.equal(cloudTaskExecuting(other.task), false);
      assert.equal(reloaded.cloudTaskExecuting(task), true);
      assert.equal(existsSync(order), false);
      assert.equal(f.trace().filter(line => line === `exec ${task}`).length, 1);
    } finally {
      controller.abort();
      writeFileSync(release, "");
      await until(() => !cloudTaskExecuting(task));
      await queued;
    }
    assert.deepEqual(await queued, ["queued:first", "queued:last"].map(stdout => ({
      status: "fulfilled", value: { stdout, stderr: "", exitCode: 0 },
    })));
    assert.equal(readFileSync(order, "utf8"), "queued:first\nqueued:last\n");
    assert.equal(existsSync(join(f.root, "finished")), true);
    assert.equal(reloaded.cloudTaskExecuting(task), false);
    assert.equal((await cloudTaskAction(task, "pause")).state, "paused");
  });
});

test("local-only HTTP routes round trip a real SDK prompt, remote tool, pause, resume and patch", { skip: !windows, timeout: 40000 }, async t => {
  const f = fixture(t);
  const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
  const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { ModelRuntime } = await jiti.import("@earendil-works/pi-coding-agent");
  const { getRpcSession } = await jiti.import("./rpc-manager.ts");
  const create = await jiti.import("../app/api/cloud/sessions/route.ts");
  const lifecycle = await jiti.import("../app/api/cloud/sessions/[id]/route.ts");
  const model = { provider: "fixture-remote", modelId: "debian-test" };
  const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
  const faux = fauxProvider({ provider: model.provider, models: [{ id: model.modelId, input: ["text", "image"] }] });
  const original = ModelRuntime.create;
  t.mock.method(ModelRuntime, "create", async options => {
    const runtime = await original.call(ModelRuntime, options);
    runtime.registerNativeProvider(faux.provider);
    await runtime.refresh({ allowNetwork: false });
    return runtime;
  });
  let firstPrompt;
  faux.setResponses([
    (context) => {
      firstPrompt = context.messages.find(message => message.role === "user")?.content;
      return fauxAssistantMessage([fauxToolCall("remote_bash", { command: "node-fixture" })], { stopReason: "toolUse" });
    },
    fauxAssistantMessage("done"),
  ]);
  const post = (data, host = "localhost") => new Request(`http://${host}/api/cloud/sessions`, {
    method: "POST", headers: { host, "X-Pi-Cloud": "status", "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  const body = { ...input, ...model, message: "Run the fixture", images: [image], requestId: crypto.randomUUID() };
  assert.equal((await create.POST(post(body, "outside.example"))).status, 403);
  assert.equal((await create.POST(post({ ...body, images: [{ ...image, data: "invalid!" }] }))).status, 400);
  assert.deepEqual(f.trace(), []);
  const first = await create.POST(post(body));
  const data = await first.json();
  assert.equal(first.status, 200, JSON.stringify(data));
  const session = getRpcSession(data.sessionId);
  try {
    assert.equal(data.task, task);
    assert.equal(session.cwd, cloudTaskCwd(task));
    await until(() => !session.isRunning());
    assert.ok(Array.isArray(firstPrompt), "the faux model received the first prompt");
    assert.deepEqual(firstPrompt.filter(block => block.type === "image"), [image]);
    assert.match(firstPrompt.find(block => block.type === "text")?.text, /Run the fixture/);
    assert.match(JSON.stringify(session.inner.messages), /answer from the fixture worker/);
    assert.deepEqual(await (await create.POST(post(body))).json(), data);
    assert.equal(f.trace().filter(value => value === "create").length, 1);
    const context = { params: Promise.resolve({ id: data.sessionId }) };
    const act = async action => {
      const result = await lifecycle.POST(post({ action, task: "1111111111111111" }), context);
      assert.equal(result.status, 200);
      return result.json();
    };
    const paused = await act("pause");
    assert.equal(paused.paused, true);
    assert.equal(readFileSync(paused.patch, "utf8"), "example patch\n");
    assert.equal((await act("resume")).paused, false);
    assert.equal((await act("export")).patch, paused.patch);
    assert.equal((await lifecycle.POST(post({ action: "exec" }), context)).status, 400);
    assert.equal((await lifecycle.POST(post({ action: "pause" }, "outside.example"), context)).status, 403);
  } finally { await session?.shutdown(); }
});

test("parallel SDK sessions on one task both complete remote_bash", { skip: !windows, timeout: 40000 }, async t => {
  const f = fixture(t);
  const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
  const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { ModelRuntime } = await jiti.import("@earendil-works/pi-coding-agent");
  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  const model = { provider: "fixture-parallel", modelId: "debian-test" };
  const faux = fauxProvider({ provider: model.provider, models: [{ id: model.modelId }] });
  const original = ModelRuntime.create;
  t.mock.method(ModelRuntime, "create", async options => {
    const runtime = await original.call(ModelRuntime, options);
    runtime.registerNativeProvider(faux.provider);
    await runtime.refresh({ allowNetwork: false });
    return runtime;
  });
  const { cwd } = await createCloudTask(input);
  const other = await createCloudTask(input);
  const sessions = [];
  const open = async () => {
    const { session } = await startRpcSession(`__fixture__${crypto.randomUUID()}`, "", cwd, { cloudTask: task, initialModel: model });
    sessions.push(session);
    return session;
  };
  try {
    const first = await open();
    const second = await open();
    const bash = command => fauxAssistantMessage([fauxToolCall("remote_bash", { command })], { stopReason: "toolUse" });
    faux.setResponses([bash("hold"), bash("queued:second-session"), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
    await first.send({ type: "prompt", message: "First prompt" });
    await until(() => existsSync(join(f.root, "started")));
    await second.send({ type: "prompt", message: "Second prompt" });
    await until(() => faux.state.callCount >= 2);
    assert.equal((await execCloudTask(other.task, "node-fixture")).exitCode, 0);
    assert.equal(existsSync(join(f.root, "finished")), false);
    assert.equal(second.isRunning(), true, "the second model ran while the first tool still owned the lock");
    writeFileSync(join(f.root, "release"), "");
    await until(() => sessions.every(session => !session.isRunning()));
    for (const [session, text] of [[first, "(no output)"], [second, "queued:second-session"]]) {
      const results = session.inner.messages.filter(message => message.role === "toolResult");
      assert.equal(results.length, 1);
      assert.equal(results[0].isError, false);
      assert.equal(results[0].content[0].text, text);
    }
    assert.equal(f.trace().filter(line => line === `exec ${task}`).length, 2);
  } finally {
    writeFileSync(join(f.root, "release"), "");
    await Promise.all(sessions.map(session => session.shutdown()));
    await until(() => !cloudTaskExecuting(task));
  }
});

test("a linked placeholder root is rejected before any create", async t => {
  const f = fixture(t);
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(f.agentDir, "cloud-workspaces"), windows ? "junction" : "dir");
  await assert.rejects(createCloudTask(input), /Invalid cloud task storage directory/);
  assert.deepEqual(readdirSync(outside), []);
  assert.deepEqual(f.trace(), []);
});
