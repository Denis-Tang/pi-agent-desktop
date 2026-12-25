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
      for (const [index, part] of reply.text.entries()) {
        await sleep(reply.gapMs ?? 0);
        send({ delta: { content: part } });
        if (index === 0) await reply.afterFirst;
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

async function until(check, ms = 60_000, label = String(check)) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(100);
  }
  assert.fail(`Timed out: ${label}`);
}

/** Read an SSE response into `events` until aborted. */
function subscribe() {
  const controller = new AbortController();
  const events = [];
  const done = (async () => {
    const res = await eventsRoute.GET(local(`/api/agent/${id}/events`, { signal: controller.signal }), params);
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block.split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join("\n");
          if (data) events.push(JSON.parse(data));
        }
      }
    } catch { /* aborted */ }
  })();
  return { events, close: () => { controller.abort(); return done; } };
}

const ended = events => events.filter(e => e.type === "message_end" && e.message?.role !== "system").map(e => e.message);
const textOf = message => typeof message.content === "string" ? message.content
  : message.content.filter(block => block.type === "text").map(block => block.text).join("");
async function transcript() {
  const res = await sessionRoute.GET(local(`/api/sessions/${id}?tail=200`), params);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.info?.id ?? id, id);
  return body;
}
function messagesOf(body) {
  const messages = body.context?.messages ?? body.messages;
  assert.ok(Array.isArray(messages), `messages in ${Object.keys(body)}`);
  return messages.filter(m => m.role !== "system");
}

test("a Worker session lists, streams, persists and reloads like a local one", { timeout: 180_000 }, async () => {
  // Listing schedules a background refresh from the "server".
  const row = await until(async () => {
    const res = await sessionsRoute.GET(local("/api/sessions"));
    const body = await res.json();
    return body.sessions.find(s => s.id === id);
  }, 30_000, "worker row");
  assert.equal(row.source, "worker");
  assert.equal(row.worker.repo, "owner/repo");

  // Turn 1: a tool call, then a reply.
  replies.push({ tool: { id: "call_1", name: "write", args: { path: "out.txt", content: "hi" } } },
    { text: ["Wrote", " the", " file."], gapMs: 50 });
  const page = subscribe();
  await until(() => page.events.some(e => e.type === "connected"), 20_000, "connected");
  const res = await agentRoute.POST(local(`/api/agent/${id}`, { method: "POST", body: JSON.stringify({ type: "prompt", message: "Write out.txt" }) }), params);
  assert.equal(res.status, 200, await res.clone().text());
  await until(() => page.events.some(e => e.type === "prompt_done"), 120_000, "turn 1 prompt_done");
  assert.equal(readFileSync(join(repo, "out.txt"), "utf8"), "hi");

  const order = page.events.map(e => e.type);
  assert.ok(order.lastIndexOf("agent_settled") < order.lastIndexOf("prompt_done"), order.join(","));
  const live1 = ended(page.events);
  assert.deepEqual(live1.map(m => m.role), ["user", "assistant", "toolResult", "assistant"]);
  const read1 = messagesOf(await transcript());
  assert.deepEqual(read1.map(m => m.role), ["user", "assistant", "toolResult", "assistant"], "no duplicates after the run");
  assert.equal(textOf(read1.at(-1)), "Wrote the file.");

  // Turn 2, with a second page joining mid-stream.
  replies.push({ text: ["Second", " turn", " is", " streaming", " slowly", "."], gapMs: 400 });
  const before = page.events.length;
  const res2 = await agentRoute.POST(local(`/api/agent/${id}`, { method: "POST", body: JSON.stringify({ type: "prompt", message: "Again" }) }), params);
  assert.equal(res2.status, 200, await res2.clone().text());
  await until(() => page.events.slice(before).some(e => e.type === "message_update"), 60_000, "turn 2 streaming");
  const midRead = messagesOf(await transcript());
  const late = subscribe();
  await until(() => page.events.slice(before).some(e => e.type === "prompt_done"), 120_000, "turn 2 prompt_done");
  await until(() => late.events.some(e => e.type === "prompt_done"), 10_000, "late page prompt_done");
  // The session bar and composer read the task state from the session read and
  // the list, not from the event stream: both must leave "running" after a
  // follow-up run ends, not only after the first one.
  const idleState = state => typeof state === "string" && state !== "starting" && state !== "running";
  await until(async () => idleState((await transcript()).worker?.state), 5_000, "turn 2 session read idle");
  await until(async () => {
    const body = await (await sessionsRoute.GET(local("/api/sessions"))).json();
    return idleState(body.sessions.find(s => s.id === id)?.worker?.state);
  }, 5_000, "turn 2 list row idle");

  // The mid-run read never shows a message before its message_end was forwarded.
  const forwardedBeforeRead = 4 + 1; // turn 1 + the "Again" user message at most
  assert.ok(midRead.length <= forwardedBeforeRead, `mid-run read had ${midRead.length} messages`);
  const connected = late.events.find(e => e.type === "connected");
  assert.ok(connected, "late page connected");
  const read2 = messagesOf(await transcript());
  assert.deepEqual(read2.map(m => m.role), ["user", "assistant", "toolResult", "assistant", "user", "assistant"]);
  assert.equal(textOf(read2.at(-1)), "Second turn is streaming slowly.");
  // One SSE epoch across both runs for the page that stayed.
  const epochs = new Set(page.events.filter(e => e.type === "connected").map(e => e.epoch));
  assert.equal(epochs.size, 1);

  await page.close();
  await late.close();
  assert.equal(localStart.mock.callCount(), 0);
  assert.deepEqual(rpc.getRpcSessionInfos(), []);
});

test("a run that finishes while no page watches is complete when the session is opened again", { timeout: 180_000 }, async () => {
  replies.push({ text: ["Finished", " while", " away."], gapMs: 100 });
  const res = await agentRoute.POST(local(`/api/agent/${id}`, { method: "POST", body: JSON.stringify({ type: "prompt", message: "Work while I am away" }) }), params);
  assert.equal(res.status, 200, await res.clone().text());
  // Nobody subscribes. Wait for the Worker itself to finish.
  await until(() => {
    const task = JSON.parse(readFileSync(join(taskDir, "task.json"), "utf8"));
    try {
      const progress = JSON.parse(readFileSync(join(taskDir, "runs", task.run.key, "progress.json"), "utf8"));
      return progress.state === "completed";
    } catch { return false; }
  }, 120_000, "worker finished");
  const messages = await until(async () => {
    const list = messagesOf(await transcript());
    return list.length === 8 ? list : null;
  }, 30_000, "reopened transcript");
  assert.equal(textOf(messages.at(-1)), "Finished while away.");
  assert.deepEqual(messages.filter(m => m.role === "user").map(textOf), ["Write out.txt", "Again", "Work while I am away"]);

  // Found on the real phone (2026-12-18): the proxy sent that turn itself, nobody
  // followed it, so it never saw the end and kept rejecting the next prompt.
  replies.push({ text: ["Next", " prompt", " ran."] });
  const next = await agentRoute.POST(local(`/api/agent/${id}`, { method: "POST", body: JSON.stringify({ type: "prompt", message: "And one more" }) }), params);
  assert.equal(next.status, 200, await next.clone().text());
  const final = await until(async () => {
    const list = messagesOf(await transcript());
    return list.length === 10 ? list : null;
  }, 120_000, "next prompt transcript");
  assert.equal(textOf(final.at(-1)), "Next prompt ran.");
  assert.equal(localStart.mock.callCount(), 0);
});

test("stop from the chat settles the run as aborted, once", { timeout: 180_000 }, async () => {
  await until(() => {
    const task = JSON.parse(readFileSync(join(taskDir, "task.json"), "utf8"));
    try { return JSON.parse(readFileSync(join(taskDir, "runs", task.run.key, "progress.json"), "utf8")).state === "completed"; }
    catch { return false; }
  }, 60_000, "previous run finished");
  replies.push({ text: Array.from({ length: 40 }, (_, i) => ` word${i}`), gapMs: 500 });
  const page = subscribe();
  await until(() => page.events.some(e => e.type === "connected"), 20_000, "connected");
  const res = await agentRoute.POST(local(`/api/agent/${id}`, { method: "POST", body: JSON.stringify({ type: "prompt", message: "Talk slowly" }) }), params);
  assert.equal(res.status, 200, await res.clone().text());
  await until(() => page.events.some(e => e.type === "message_update"), 60_000, "slow reply streaming");
  const stopAt = page.events.length;
  const stop = await agentRoute.POST(local(`/api/agent/${id}`, { method: "POST", body: JSON.stringify({ type: "abort" }) }), params);
  assert.equal(stop.status, 200, await stop.clone().text());
  await until(() => page.events.slice(stopAt).some(e => e.type === "prompt_done"), 60_000, "stopped prompt_done");
  const after = page.events.slice(stopAt);
  assert.equal(after.find(e => e.type === "prompt_done").aborted, true, after.map(e => e.type).join(","));
  assert.equal(after.find(e => e.type === "agent_settled")?.aborted, true);
  const task = JSON.parse(readFileSync(join(taskDir, "task.json"), "utf8"));
  assert.equal(JSON.parse(readFileSync(join(taskDir, "runs", task.run.key, "progress.json"), "utf8")).state, "stopped");
  await sleep(1500);
  // Before the stop the page may see the previous turn settle: it ended unwatched
  // just as this page subscribed, so it was announced as running and then done.
  const seen = page.events.filter(e => e.type !== "message_update").map(e => e.type + (e.aborted !== undefined ? `(${e.aborted})` : ""));
  assert.equal(page.events.slice(stopAt).filter(e => e.type === "prompt_done").length, 1, `one prompt_done after the stop: ${seen.join(" ")}`);
  await page.close();
  assert.equal(localStart.mock.callCount(), 0);
});

test("streaming prompts reach the same live Worker run and a settled run rejects them", { timeout: 180_000 }, async t => {
  // This test also runs independently: register the initial cached task row.
  await until(async () => {
    const response = await sessionsRoute.GET(local("/api/sessions"));
    return (await response.json()).sessions.some(row => row.id === id);
  }, 30_000, "worker row");
  const { POST: workerRPC } = await jiti.import("../app/api/cloud/worker/route.ts");
  const activeRun = () => JSON.parse(readFileSync(join(taskDir, "task.json"), "utf8")).run;
  const send = (message, streamingBehavior) => agentRoute.POST(local(`/api/agent/${id}`, {
    method: "POST", body: JSON.stringify({ type: "prompt", message, streamingBehavior }),
  }), params);
  const gate = Promise.withResolvers();
  const page = subscribe();
  t.after(async () => { gate.resolve(); await page.close(); });
  await until(() => page.events.some(e => e.type === "connected"), 20_000, "connected");
  const previous = page.events.length;
  replies.push({ text: ["First", " response"], afterFirst: gate.promise }, { text: ["Steered"] }, { text: ["Followed up"] });
  assert.equal((await send("Start the gated run")).status, 200);
  await until(() => page.events.slice(previous).some(e => e.type === "message_update"), 60_000, "active model stream");
  const original = activeRun();
  const mismatch = await workerRPC(local("/api/cloud/worker", {
    method: "POST", headers: { "content-type": "application/json", "x-pi-cloud": "status" },
    body: JSON.stringify({ action: "send", serverId, id: taskId, requestId: randomUUID(),
      expectedRunKey: randomUUID(), prompt: "Do not deliver to another run", streamingBehavior: "steer" }),
  }));
  assert.equal(mismatch.status, 409, await mismatch.clone().text());
  const plainBusy = await send("Do not send an ordinary prompt while running");
  assert.equal(plainBusy.status, 409);
  for (const [message, behavior] of [["Interject now", "steer"], ["Ask afterward", "followUp"]]) {
    const response = await send(message, behavior);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual((await response.json()).data, { accepted: true, runKey: original.key });
    assert.deepEqual(activeRun(), original, "both the run key and the Worker process stay unchanged");
  }
  const beforeRelease = page.events.length;
  gate.resolve();
  await until(() => page.events.slice(beforeRelease).some(e => e.type === "prompt_done"), 60_000, "queued messages complete");
  assert.deepEqual(ended(page.events.slice(previous)).map(textOf),
    ["Start the gated run", "First response", "Interject now", "Steered", "Ask afterward", "Followed up"]);
  assert.equal(page.events.slice(beforeRelease).filter(e => e.type === "prompt_done").length, 1);
  assert.deepEqual(messagesOf(await transcript()).slice(-6).map(textOf),
    ["Start the gated run", "First response", "Interject now", "Steered", "Ask afterward", "Followed up"]);
  const idle = await send("Do not start a new run", "followUp");
  assert.equal(idle.status, 409);
  assert.deepEqual(await idle.json(), { accepted: false, code: "prompt_rejected", error: "Worker prompt rejected" });
  assert.deepEqual(activeRun(), original);
});
