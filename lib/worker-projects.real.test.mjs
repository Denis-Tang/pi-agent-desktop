// P3 end to end with nothing faked but SSH and the model provider: the real
// worker (main.mjs, run.mjs, environment.mjs, projects.mjs) with a local
// OpenAI-compatible stub, behind the real desktop routes. Two sessions of one
// project: the first installs a "global tool" from the repository's
// .agents/environment.json into the persistent environment, the second finds it
// on PATH from a bash tool call; finishing the first removes its checkout but
// keeps its transcript. `ssh` runs worker/main.mjs locally (as in
// lib/worker-chat.real.test.mjs).
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const home = mkdtempSync(join(tmpdir(), "pi-worker-projects-real-"));
const serverHome = join(home, "server");
const root = join(serverHome, ".pi-worker");
process.env.PI_AGENT_HOME = join(home, "desktop");
process.env.PI_CODING_AGENT_DIR = join(home, "desktop", "agent");
const main = fileURLToPath(new URL("../worker/main.mjs", import.meta.url));
const workerEnv = { ...process.env, HOME: serverHome, USERPROFILE: serverHome };
delete workerEnv.PI_CODING_AGENT_DIR;
const repoName = "owner/repo";

// ---- model stub -------------------------------------------------------------
const replies = [];
const toolResults = [];
const model = createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    const request = JSON.parse(body);
    for (const message of request.messages ?? []) {
      if (message.role === "tool") toolResults.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content));
    }
    const reply = replies.shift() ?? { text: "(no scripted reply)" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = delta => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m1", choices: [{ index: 0, ...delta }] })}\n\n`);
    if (reply.tool) {
      send({ delta: { role: "assistant", tool_calls: [{ index: 0, id: reply.tool.id, type: "function", function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) } }] } });
      send({ delta: {}, finish_reason: "tool_calls" });
    } else {
      send({ delta: { role: "assistant", content: reply.text } });
      send({ delta: {}, finish_reason: "stop" });
    }
    res.end("data: [DONE]\n\n");
  });
});
await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));

// ---- server home: two ready sessions of one project --------------------------
mkdirSync(join(root, "agent"), { recursive: true });
writeFileSync(join(root, "agent", "auth.json"), "{}");
writeFileSync(join(root, "agent", "models.json"), JSON.stringify({ providers: { mock: {
  baseUrl: `http://127.0.0.1:${model.address().port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "m1" }],
} } }));
// The repository's install command (Antigravity's convention) installs a tool the
// way `npm i -g` would: into $npm_config_prefix/bin, which P3 keeps on PATH.
const install = [
  'mkdir -p "$npm_config_prefix/bin"',
  'printf \'#!/bin/sh\\necho hello-from-project-tool\\n\' > "$npm_config_prefix/bin/hello-tool"',
  'chmod +x "$npm_config_prefix/bin/hello-tool"',
  'echo repo >> "$PI_PROJECT_ENV/setup-runs.txt"',
].join(" && ");
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
  { cwd, env: workerEnv, encoding: "utf8" }).trim();
function session() {
  const id = randomUUID(), run = randomUUID();
  const dir = join(root, "tasks", id), repo = join(dir, "repo");
  mkdirSync(join(dir, "runs", run), { recursive: true });
  mkdirSync(join(repo, ".agents"), { recursive: true });
  git(repo, "init", "-q", "-b", "work");
  writeFileSync(join(repo, "README.md"), "hello\n");
  writeFileSync(join(repo, ".agents", "environment.json"), JSON.stringify({ install }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "remote", "add", "origin", `https://github.com/${repoName}.git`);
  const startHead = git(repo, "rev-parse", "HEAD");
  const startTree = git(repo, "rev-parse", "HEAD^{tree}");
  writeFileSync(join(dir, "checkout.json"), JSON.stringify({ startTree, startHead, setup: "pending" }));
  writeFileSync(join(dir, "runs", run, "request.json"), JSON.stringify({ prompt: "Set up" }));
  writeFileSync(join(dir, "runs", run, "progress.json"), JSON.stringify({ state: "completed", output: "ready" }));
  writeFileSync(join(dir, "task.json"), JSON.stringify({ id, repo: repoName, base: "main", branch: "work",
    model: "mock/m1", requests: [], firstRunKey: run, run: { key: run, pid: 0, identity: null } }));
  return { id, dir, repo };
}
const first = session();
const second = session();

// ---- ssh -> local worker/main.mjs --------------------------------------------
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
const sessionsRoute = await jiti.import("../app/api/sessions/route.ts");
const sessionRoute = await jiti.import("../app/api/sessions/[id]/route.ts");
const agentRoute = await jiti.import("../app/api/agent/[id]/route.ts");
const local = (path, init = {}) => new Request(`http://localhost${path}`, { ...init, headers: { host: "localhost", ...init.headers } });
const idOf = s => workerSessionId({ serverId, taskId: s.id });
const prompt = async (s, message) => {
  const res = await agentRoute.POST(local(`/api/agent/${idOf(s)}`, { method: "POST", body: JSON.stringify({ type: "prompt", message }) }),
    { params: Promise.resolve({ id: idOf(s) }) });
  return { status: res.status, body: await res.json() };
};

after(async () => {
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

test("local-only Stable hides saved Worker project sessions and rejects reads and prompts without spawning SSH", async () => {
  const listRes = await sessionsRoute.GET(local("/api/sessions"));
  assert.equal(listRes.status, 200);
  const body = await listRes.json();
  for (const s of [first, second]) {
    assert.equal(body.sessions.some(row => row.id === idOf(s)), false);
    const readRes = await sessionRoute.GET(local(`/api/sessions/${idOf(s)}?tail=200`), { params: Promise.resolve({ id: idOf(s) }) });
    assert.equal(readRes.status, 409);
    assert.equal((await readRes.json()).code, "worker_session");
    const promptRes = await prompt(s, "Hello");
    assert.equal(promptRes.status, 409);
    assert.equal(promptRes.body.code, "worker_session");
    assert.equal(existsSync(s.repo), true);
  }
  assert.equal(workerProcesses.length, 0);
  assert.equal(toolResults.length, 0);
  assert.equal(localStart.mock.callCount(), 0);
});
