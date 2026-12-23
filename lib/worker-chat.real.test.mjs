// P2 end to end with nothing faked but SSH and the model provider: the real
// worker/main.mjs + run.mjs (real pi SDK, a local OpenAI-compatible stub as the
// model) behind the real registry, mirror, proxy and Next route handlers.
// `ssh` is replaced by running worker/main.mjs locally with HOME set to a
// fake server home, as in lib/cloud-delivery.integration.test.mjs.
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const home = mkdtempSync(join(tmpdir(), "pi-worker-real-"));
const serverHome = join(home, "server");
const root = join(serverHome, ".pi-worker");
process.env.PI_AGENT_HOME = join(home, "desktop");
process.env.PI_CODING_AGENT_DIR = join(home, "desktop", "agent");
const main = fileURLToPath(new URL("../worker/main.mjs", import.meta.url));
const workerEnv = { ...process.env, HOME: serverHome, USERPROFILE: serverHome };
delete workerEnv.PI_CODING_AGENT_DIR;

// ---- model stub: OpenAI chat-completions streaming --------------------------
const replies = [];
const requests = [];
const model = createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", async () => {
    requests.push(JSON.parse(body));
    const reply = replies.shift() ?? { text: ["(no scripted reply)"] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = delta => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m1",
      choices: [{ index: 0, ...delta }] })}\n\n`);
    if (reply.tool) {
      send({ delta: { role: "assistant", tool_calls: [{ index: 0, id: reply.tool.id, type: "function", function: { name: reply.tool.name, arguments: "" } }] } });
      send({ delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(reply.tool.args) } }] } });
      send({ delta: {}, finish_reason: "tool_calls" });
    } else {
      send({ delta: { role: "assistant", content: "" } });
      for (const part of reply.text) {
        await sleep(reply.gapMs ?? 0);
        send({ delta: { content: part } });
      }
      send({ delta: {}, finish_reason: "stop" });
    }
    res.end("data: [DONE]\n\n");
  });
});
await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
const port = model.address().port;

// ---- fake server home with one ready task ------------------------------------
const taskId = randomUUID();
const firstRun = randomUUID();
const taskDir = join(root, "tasks", taskId);
const repo = join(taskDir, "repo");
mkdirSync(join(root, "agent"), { recursive: true });
writeFileSync(join(root, "agent", "auth.json"), "{}");
writeFileSync(join(root, "agent", "models.json"), JSON.stringify({ providers: { mock: {
  baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "m1" }],
} } }));
mkdirSync(join(taskDir, "runs", firstRun), { recursive: true });
mkdirSync(repo);
const git = (...args) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
  { cwd: repo, env: workerEnv, stdio: "ignore" });
git("init", "-q", "-b", "work");
writeFileSync(join(repo, "README.md"), "hello\n");
git("add", ".");
git("commit", "-q", "-m", "init");
writeFileSync(join(taskDir, "checkout.json"), "true");
writeFileSync(join(taskDir, "runs", firstRun, "request.json"), JSON.stringify({ prompt: "Set up the task" }));
writeFileSync(join(taskDir, "runs", firstRun, "progress.json"), JSON.stringify({ state: "completed", output: "ready" }));
writeFileSync(join(taskDir, "task.json"), JSON.stringify({ id: taskId, repo: "owner/repo", base: "main", branch: "work",
  model: "mock/m1", requests: [], firstRunKey: firstRun, run: { key: firstRun, pid: 0, identity: null } }));

// ---- ssh -> local worker/main.mjs ------------------------------------------
const { spawn: realSpawn, execFile: realExecFile } = childProcess;
const workerProcesses = [];
function localWorker() {
  const child = realSpawn(process.execPath, [main], { cwd: root, env: workerEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  workerProcesses.push(child);
  return child;
}
childProcess.spawn = (command, args, options) => command === "ssh" ? localWorker() : realSpawn(command, args, options);
childProcess.execFile = (command, args, options, cb) => {
  if (command !== "ssh") return realExecFile(command, args, options, cb);
  const child = localWorker();
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  child.on("close", code => cb(code ? Object.assign(Error("ssh"), { code }) : null, stdout, stderr));
  return child;
};
syncBuiltinESMExports();

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const rpc = await jiti.import("./rpc-manager.ts");
const localStart = mock.method(rpc, "startRpcSession", () => assert.fail("a Worker session must never start locally"));
const { saveServers } = await jiti.import("./cloud-servers.ts");
const { workerSessionId } = await jiti.import("./worker-chat.ts");
const serverId = randomUUID();
await saveServers([{ id: serverId, name: "Phone", sshHost: "fake-phone", enabled: true }], "0");
const id = workerSessionId({ serverId, taskId });

const sessionsRoute = await jiti.import("../app/api/sessions/route.ts");
const sessionRoute = await jiti.import("../app/api/sessions/[id]/route.ts");
const agentRoute = await jiti.import("../app/api/agent/[id]/route.ts");
const eventsRoute = await jiti.import("../app/api/agent/[id]/events/route.ts");
const local = (path, init = {}) => new Request(`http://localhost${path}`, { ...init, headers: { host: "localhost", ...init.headers } });
const params = { params: Promise.resolve({ id }) };

after(async () => {
  // Proxies reconnect follows on a timer; stop them before killing the "ssh" children.
  for (const proxy of globalThis.__piWorkerProxies?.values() ?? []) {
    proxy.listeners?.clear();
    proxy.active = false;
    proxy.close?.();
  }
  await sleep(300);
  for (const child of workerProcesses) child.kill();
  model.closeAllConnections();
  model.close();
  await sleep(200);
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test("local-only Stable hides saved Worker sessions and rejects reads, prompts, stops and streams without spawning SSH", async () => {
  const beforeTask = readFileSync(join(taskDir, "task.json"), "utf8");
  const listRes = await sessionsRoute.GET(local("/api/sessions"));
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.sessions.find(s => s.id === id), undefined);

  for (const res of [
    await sessionRoute.GET(local(`/api/sessions/${id}?tail=200`), params),
    await agentRoute.POST(local(`/api/agent/${id}`, { method: "POST", body: JSON.stringify({ type: "prompt", message: "Write out.txt" }) }), params),
    await agentRoute.POST(local(`/api/agent/${id}`, { method: "POST", body: JSON.stringify({ type: "abort" }) }), params),
    await eventsRoute.GET(local(`/api/agent/${id}/events`), params),
  ]) {
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, "worker_session");
  }

  assert.equal(workerProcesses.length, 0);
  assert.equal(requests.length, 0);
  assert.equal(localStart.mock.callCount(), 0);
  assert.deepEqual(rpc.getRpcSessionInfos(), []);
  assert.equal(readFileSync(join(taskDir, "task.json"), "utf8"), beforeTask);
});
