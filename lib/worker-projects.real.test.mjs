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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const workerRoute = await jiti.import("../app/api/_cloud/worker/route.ts");
const local = (path, init = {}) => new Request(`http://localhost${path}`, { ...init, headers: { host: "localhost", ...init.headers } });
const worker = async body => {
  const res = await workerRoute.POST(local("/api/cloud/worker", { method: "POST", body: JSON.stringify({ serverId, ...body }),
    headers: { "content-type": "application/json", "x-pi-cloud": "status", "sec-fetch-site": "same-origin" } }));
  return { status: res.status, body: await res.json() };
};
const idOf = s => workerSessionId({ serverId, taskId: s.id });
const prompt = async (s, message) => {
  const res = await agentRoute.POST(local(`/api/agent/${idOf(s)}`, { method: "POST", body: JSON.stringify({ type: "prompt", message }) }),
    { params: Promise.resolve({ id: idOf(s) }) });
  return { status: res.status, body: await res.json() };
};
const transcript = async s => {
  const res = await sessionRoute.GET(local(`/api/sessions/${idOf(s)}?tail=200`), { params: Promise.resolve({ id: idOf(s) }) });
  assert.equal(res.status, 200);
  const body = await res.json();
  return (body.context?.messages ?? body.messages ?? []).filter(m => m.role !== "system");
};
const progress = s => {
  const task = JSON.parse(readFileSync(join(s.dir, "task.json"), "utf8"));
  try { return JSON.parse(readFileSync(join(s.dir, "runs", task.run.key, "progress.json"), "utf8")); } catch { return {}; }
};
async function until(check, ms, label) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    const value = await check();
    if (value) return value;
  }
  assert.fail(`Timed out: ${label}`);
}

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

test("two sessions share one project environment; finishing one keeps its transcript", { timeout: 240_000 }, async () => {
  // The desktop lists both sessions (background refresh from the "server").
  await until(async () => {
    const body = await (await sessionsRoute.GET(local("/api/sessions"))).json();
    return [first, second].every(s => body.sessions.some(row => row.id === idOf(s)));
  }, 30_000, "sessions listed");

  // A project script set from the desktop runs after the repository command.
  // projectSet takes the project lock with flock(1), which the Worker requires on
  // its Linux server (docs/agents/native-debian.md); Windows has none, so there the
  // test writes the same project.json directly (lock behaviour: worker/projects.test.mjs).
  const script = 'echo project >> "$PI_PROJECT_ENV/setup-runs.txt"';
  if (process.platform === "win32") {
    const dir = join(root, "projects", "owner", "repo");
    mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(dir, "project.json"), JSON.stringify({ schema: 1, repo: repoName, setup: script, createdAt: now, updatedAt: now }));
  } else {
    const set = await worker({ action: "projectSet", repo: repoName, setup: script });
    assert.equal(set.status, 200, JSON.stringify(set.body));
  }

  // Session 1: setup (repo install + project script), then the model.
  replies.push({ text: "First session ready." });
  assert.equal((await prompt(first, "Hello")).status, 200);
  await until(() => progress(first).state === "completed", 120_000, "first turn");
  const setup1 = JSON.parse(readFileSync(join(first.dir, "setup.json"), "utf8"));
  assert.equal(setup1.state, "done", JSON.stringify(setup1));
  const envDir = join(root, "projects", "owner", "repo", "environment");
  assert.deepEqual(readFileSync(join(envDir, "setup-runs.txt"), "utf8").trim().split(/\r?\n/), ["repo", "project"]);

  // Session 2: its own setup runs too, and a bash tool call finds the tool
  // session 1 installed into the persistent environment.
  replies.push({ tool: { id: "call_1", name: "bash", args: { command: "hello-tool" } } }, { text: "Ran the tool." });
  assert.equal((await prompt(second, "Use the project tool")).status, 200);
  await until(() => progress(second).state === "completed", 120_000, "second turn");
  assert.ok(toolResults.some(text => text.includes("hello-from-project-tool")), `tool output: ${toolResults.join(" | ")}`);
  // A follow-up does not run setup again.
  replies.push({ text: "No setup this time." });
  assert.equal((await prompt(second, "Again")).status, 200);
  await until(() => progress(second).state === "completed" && progress(second).output?.includes("No setup"), 120_000, "follow-up");
  assert.deepEqual(readFileSync(join(envDir, "setup-runs.txt"), "utf8").trim().split(/\r?\n/), ["repo", "project", "repo", "project"]);

  // The project list counts both sessions.
  const projects = await until(async () => {
    const reply = await worker({ action: "projects" });
    return reply.status === 200 ? reply.body : null;
  }, 30_000, "projects");
  const row = projects.projects.find(p => p.repo.toLowerCase() === repoName);
  assert.equal(row?.sessions.total, 2, JSON.stringify(projects));

  // Finish session 1 (no changes since it started): checkout removed, transcript kept.
  const before = await transcript(first);
  const finished = await worker({ action: "finish", id: first.id });
  assert.deepEqual(finished.body, { id: first.id, finished: true });
  assert.equal(existsSync(first.repo), false);
  assert.deepEqual((await transcript(first)).map(m => m.role), before.map(m => m.role));
  const refused = await prompt(first, "More please");
  assert.equal(refused.body.code, "prompt_rejected", JSON.stringify(refused.body));
  // The environment (tools) survives finishing a session.
  assert.ok(existsSync(join(envDir, "tools", "bin", "hello-tool")));

  // An edited session refuses to finish without force.
  writeFileSync(join(second.repo, "notes.md"), "unpushed work\n");
  const blocked = await worker({ action: "finish", id: second.id });
  assert.deepEqual(blocked.body, { id: second.id, blocked: "unpushed" });
  assert.equal(existsSync(second.repo), true);

  assert.equal(localStart.mock.callCount(), 0);
});
