import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemMessage, getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";
import { Type } from "typebox";
import { linkDirectory } from "../scripts/test-platform.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true, tsconfigPaths: true });
const { AgentSession, ModelRuntime, SessionManager, defineTool } = await jiti.import("@earendil-works/pi-coding-agent");
const { cloudTaskCwd } = await jiti.import("./cloud-task.ts");
const { createCloudAgentSession, createCloudSessionServices } = await jiti.import("./cloud-session-policy.ts");
const { startRpcSession, setRpcChatUnlock, setRpcSessionTools } = await jiti.import("./rpc-manager.ts");
const { createAgentEventStream } = await jiti.import("./agent-event-stream.ts");
const { appendSessionToolSelection } = await jiti.import("./session-tool-selection.ts");
const { POST: postAgentCommand } = await jiti.import("../app/api/agent/[id]/route.ts");

const task = "0123456789abcdef";
const liveTools = ["remote_bash", "remote_edit", "remote_find", "remote_grep", "remote_ls", "remote_read", "remote_write"];
const selection = { provider: "cloud-fixture", modelId: "faux-cloud" };
const png = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
const startNew = (cwd, options) => startRpcSession(`__fixture__${randomUUID()}`, "", cwd, options);
const tick = () => new Promise(setImmediate);

async function fixture(t, { paused = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-cloud-rpc-"));
  const agentDir = join(dir, "agent");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const wrappers = [];
  t.after(async () => {
    await Promise.all(wrappers.map((wrapper) => wrapper.shutdown()));
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const cwd = cloudTaskCwd(task);
  const bindings = join(agentDir, "pi-web", "cloud-tasks");
  const bindingPath = join(bindings, `${task}.json`);
  await Promise.all([mkdir(cwd, { recursive: true }), mkdir(bindings, { recursive: true })]);
  const setPaused = (value) => writeFile(bindingPath, JSON.stringify({
    task, runtime: "debian", repo: "fixture/example", base: "main", paused: value, pending: false,
    serverId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", sshHost: "honor-dev", snapshot: "a".repeat(40), github_sha: "b".repeat(40),
  }));
  await setPaused(paused);
  const faux = fauxProvider({ provider: selection.provider, models: [
    { id: selection.modelId, input: ["text", "image"] }, { id: "text-only", input: ["text"] },
  ] });
  const original = ModelRuntime.create;
  t.mock.method(ModelRuntime, "create", async (options) => {
    const runtime = await original.call(ModelRuntime, options);
    runtime.registerNativeProvider(faux.provider);
    await runtime.refresh({ allowNetwork: false });
    return runtime;
  });
  const keep = ({ session }) => (wrappers.push(session), session);
  return { agentDir, bindingPath, dir, cwd, setPaused, faux, keep };
}

async function assertRemoteSession(session) {
  assert.equal(session.isCloudSession(), true);
  assert.deepEqual((await session.send({ type: "get_tools" })).map((tool) => {
    assert.equal(tool.sourceInfo.source, "sdk");
    assert.equal(tool.active, true);
    return tool.name;
  }).sort(), liveTools);
  assert.deepEqual(await session.send({ type: "get_commands" }), { commands: [] });
  assert.equal(session.inner.resourceLoader.getExtensions().extensions.length, 0);
  assert.deepEqual(session.inner.resourceLoader.getAgentsFiles().agentsFiles, []);
  assert.deepEqual(session.inner.promptTemplates, []);
  assert.deepEqual(session.inner.resourceLoader.getSkills().skills, []);
  const state = await session.send({ type: "get_state" });
  assert.match(state.systemPrompt, /remote_\* tools.*repository root.*paths relative/);
  return state;
}

test("reserved cwd requires an explicit matching task and isolates both fresh and persisted sessions", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const alias = join(f.dir, "alias");
  await linkDirectory(f.cwd, alias);
  await assert.rejects(startNew(f.cwd), /matching cloud task binding/);
  await assert.rejects(startNew(alias), /matching cloud task binding/);
  await assert.rejects(startNew(f.cwd, { cloudTask: "aaaaaaaaaaaaaaaa" }), /matching cloud task binding/);
  await assert.rejects(startNew(f.dir, { cloudTask: task }), /matching cloud task binding/);
  await assert.rejects(startNew(`${f.cwd}/../..`), /reserved cloud workspace path/);
  const unknown = "ffffffffffffffff";
  await assert.rejects(startNew(cloudTaskCwd(unknown), { cloudTask: unknown }), /invalid cloud task binding/);

  const marker = join(f.dir, "local-extension-ran");
  await mkdir(join(f.agentDir, "extensions"));
  await writeFile(join(f.agentDir, "extensions", "local.mjs"), `
    import { writeFileSync } from 'node:fs';
    export default () => writeFileSync(${JSON.stringify(marker)}, 'ran');
  `);
  await writeFile(join(f.agentDir, "SYSTEM.md"), "LOCAL SYSTEM MARKER");
  await writeFile(join(f.cwd, "AGENTS.md"), "LOCAL CONTEXT MARKER");
  await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ defaultTools: ["bash", "powershell", "+codemode"] }));

  const fresh = f.keep(await startNew(alias, { cloudTask: task, toolNames: ["bash", "write"], initialModel: selection }));
  assert.equal(fresh.cwd.toLowerCase(), f.cwd.toLowerCase());
  assert.deepEqual((await assertRemoteSession(fresh)).model, { id: selection.modelId, provider: selection.provider });
  for (const type of ["bash", "shell", "set_tools", "reload", "fork", "fork_branch", "clone", "navigate_tree", "new_session", "switch_session", "set_cwd", "extension_ui_input"]) {
    await assert.rejects(fresh.send({ type, command: "echo local", toolNames: ["bash"] }), /unavailable in cloud task sessions/);
  }
  await assert.rejects(setRpcSessionTools(fresh.sessionId, fresh.sessionFile, ["bash"]), /unavailable/);
  await assert.rejects(setRpcChatUnlock(fresh.sessionId, fresh.sessionFile, false), /unavailable/);
  await assert.rejects(fresh.send({ type: "prompt", message: "  !echo local" }), /Local shell commands/);
  await assert.rejects(fresh.send({ type: "queue_composer", message: '<referenced-session id="local">secret</referenced-session>' }), /Local session references/);

  let request;
  f.faux.setResponses([(context) => { request = context; return fauxAssistantMessage("cloud reply"); }]);
  const events = createAgentEventStream(new Request("http://localhost/events"), fresh.sessionId, Promise.resolve(fresh)).getReader();
  try {
    await fresh.send({ type: "prompt", message: "/skill:local @local.txt" });
    let frames = "";
    while (!frames.includes('"type":"prompt_done"')) {
      const { value, done } = await events.read();
      assert.equal(done, false);
      frames += new TextDecoder().decode(value);
    }
    assert.match(frames, /"type":"message_update"/);
    assert.match(frames, /cloud reply/);
  } finally { await events.cancel(); }
  assert.deepEqual(getCurrentTools(request.messages).map(({ name }) => name).sort(), liveTools);
  const prompt = getSystemMessageText(getCurrentSystemMessage(request.messages));
  assert.match(prompt, /bound remote task/);
  assert.doesNotMatch(prompt, /LOCAL (SYSTEM|CONTEXT) MARKER/);
  assert.match(JSON.stringify(request.messages), /\/skill:local @local\.txt/);
  await assert.rejects(readFile(marker), { code: "ENOENT" });

  const { sessionId, sessionFile } = fresh;
  await fresh.shutdown();
  // Simulate a pre-policy transcript with a pinned local shell and declarations.
  const manager = SessionManager.open(sessionFile);
  appendSessionToolSelection(manager, ["bash", "write", "powershell"]);
  manager.appendMessage({ role: "system", content: "OLD HOST PROMPT", timestamp: Date.now(), toolsAdded: [
    { name: "powershell", description: "legacy", parameters: { type: "object", properties: {} } },
  ] });
  await assert.rejects(setRpcSessionTools(sessionId, sessionFile, []), /unavailable/);
  await assert.rejects(setRpcChatUnlock(sessionId, sessionFile, false), /unavailable/);
  const resumed = f.keep(await startRpcSession(sessionId, sessionFile, f.dir, { cloudTask: unknown, toolNames: [] }));
  const state = await assertRemoteSession(resumed);
  assert.deepEqual(state.model, { id: selection.modelId, provider: selection.provider });
  assert.doesNotMatch(state.systemPrompt, /OLD HOST PROMPT/);
  assert.deepEqual(await resumed.send({ type: "get_last_assistant_text" }), { text: "cloud reply" });
  const send = (body) => postAgentCommand(new Request(`http://localhost/api/agent/${sessionId}`, {
    method: "POST", headers: { host: "localhost", "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ id: sessionId }) });
  const callsBefore = f.faux.state.callCount;
  const rejected = [
    [{ message: "!echo local" }, /Local shell commands/],
    [{ message: '<referenced-session id="private">secret</referenced-session>' }, /Local session references/],
    [{ message: '<attached_file name="private.txt">secret</attached_file>' }, /Local file attachments/],
    [{ message: "Look", images: [{ ...png, mimeType: "text/plain" }] }, /valid base64 image/],
    [{ message: "Look", images: [{ ...png, data: "invalid base64" }] }, /valid base64 image/],
  ];
  for (const type of ["prompt", "queue_composer", "steer", "follow_up"]) {
    for (const [body, error] of rejected) {
      const response = await send({ type, images: [png], ...body });
      assert.equal(response.ok, false, `${type}: ${body.message}`);
      assert.match((await response.json()).error, error);
    }
  }
  assert.equal(f.faux.state.callCount, callsBefore);
  assert.deepEqual((await resumed.send({ type: "get_state" })).queuedMessages.pending, []);

  await resumed.send({ type: "set_model", provider: selection.provider, modelId: "text-only" });
  const unsupported = await send({ type: "prompt", message: "Look", images: [png] });
  assert.equal(unsupported.ok, false);
  assert.match((await unsupported.json()).error, /supports images/);
  assert.equal(f.faux.state.callCount, callsBefore);
  await resumed.send({ type: "set_model", ...selection });

  const nextPrompt = '/api/cloud uses @scope/pkg, @path, #"session" and D:/example/notes.txt for issue #42';
  request = undefined;
  f.faux.setResponses([(context) => { request = context; return fauxAssistantMessage("cloud continued"); }]);
  const continued = await send({ type: "prompt", message: nextPrompt, images: [png] });
  assert.equal(continued.status, 200, JSON.stringify(await continued.json()));
  await resumed.inner.waitForIdle();
  while (resumed.isRunning()) await tick();
  assert.deepEqual(request.messages.findLast(message => message.role === "user").content, [{ type: "text", text: nextPrompt }, png]);
  assert.deepEqual(getCurrentTools(request.messages).map(({ name }) => name).sort(), liveTools);
  assert.doesNotMatch(getSystemMessageText(getCurrentSystemMessage(request.messages)), /OLD HOST PROMPT/);

  const delivered = Promise.withResolvers();
  f.faux.setResponses([(context) => { delivered.resolve(context); return fauxAssistantMessage("queued image received"); }]);
  const queued = await send({ type: "queue_composer", message: "", images: [png] });
  assert.equal(queued.status, 200, JSON.stringify(await queued.json()));
  const queuedContext = await delivered.promise;
  const queuedPrompt = queuedContext.messages.findLast(message => message.role === "user").content;
  assert.deepEqual(queuedPrompt.filter(block => block.type === "image"), [png]);
  await resumed.inner.waitForIdle();
  while (resumed.isRunning()) await tick();
  assert.equal(f.faux.state.callCount, callsBefore + 2);
});

test("cloud /swarm: two live, isolated children share the board, report to the caller and persist in the sidebar", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const { GET: board } = await jiti.import("../app/api/cloud/swarm/[id]/route.ts");
  const { getRpcSessionInfos } = await jiti.import("./rpc-manager.ts");
  const { readSessionInfo } = await jiti.import("./session-reader.ts");
  const { buildSessionTree } = await jiti.import("./sidebar-session-nodes.ts");
  const parent = f.keep(await startNew(f.cwd, { cloudTask: task, initialModel: selection }));
  const id = parent.sessionId;
  const snapshot = (target = id, extra = {}) => board(new Request(`http://localhost/api/cloud/swarm/${target}`, {
    headers: { host: "localhost", "x-pi-cloud": "status", ...extra },
  }), { params: Promise.resolve({ id: target }) });
  assert.equal((await snapshot()).status, 204);
  assert.equal((await snapshot(id, { origin: "https://example.org" })).status, 403);
  const call = (tool, args) => fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
  const members = [{ name: "api", task: "Inspect the API" }, { name: "verifier", task: "Review the checks" }];
  const bothStarted = Promise.withResolvers();
  const release = Promise.withResolvers();
  const requests = [];
  const child = async context => {
    if (getCurrentTools(context.messages).some(tool => tool.name === "remote_swarm_run")) {
      return fauxAssistantMessage("early leader return");
    }
    requests.push(context);
    if (requests.length === 2) bothStarted.resolve();
    await release.promise;
    return call("remote_swarm_board", { message: "check-in" });
  };
  const results = [];
  const report = context => { results.push(context); return fauxAssistantMessage("worker done"); };
  let summary, leader, awakened;
  f.faux.setResponses([
    context => { leader = context; return call("remote_swarm_run", { members }); }, child, child, report, report,
    call("remote_swarm_board", { message: "@verifier recheck API" }),
    context => { awakened = context; return fauxAssistantMessage("second pass done"); },
    context => { summary = context; return fauxAssistantMessage("verified together"); },
  ]);
  const response = await postAgentCommand(new Request(`http://localhost/api/agent/${id}`, {
    method: "POST", headers: { host: "localhost", "Content-Type": "application/json" },
    body: JSON.stringify({ type: "prompt", message: "/swarm Inspect and verify the API" }),
  }), { params: Promise.resolve({ id }) });
  assert.equal(response.status, 200, JSON.stringify(await response.json()));
  let children;
  const deadline = setTimeout(() => bothStarted.reject(new Error(`Parallel dispatch stalled: ${JSON.stringify(parent.inner.messages.slice(-3))}`)), 8000);
  try {
    await Promise.race([bothStarted.promise, parent.inner.waitForIdle().then(() => { throw new Error(`Swarm finished before both children started: ${JSON.stringify(parent.inner.messages.slice(-3))}`); })]);
    const live = await (await snapshot()).json();
    assert.equal(live.members.length, 2);
    assert.equal((await snapshot(randomUUID())).status, 204);
    children = getRpcSessionInfos().filter(s => s.relation?.parentSessionId === id);
    assert.equal(children.length, 2);
    assert.deepEqual(new Set(children.map(s => s.id)), new Set(live.members.map(m => m.sessionId)));
    // A second, idle view of this binding cannot pause a busy team.
    const idle = f.keep(await startNew(f.cwd, { cloudTask: task, initialModel: selection }));
    const { POST: action } = await jiti.import("../app/api/cloud/sessions/[id]/route.ts");
    const pause = await action(new Request(`http://localhost/api/cloud/sessions/${idle.sessionId}`, {
      method: "POST", headers: { host: "localhost", "x-pi-cloud": "status", "Content-Type": "application/json" },
      body: JSON.stringify({ action: "pause" }),
    }), { params: Promise.resolve({ id: idle.sessionId }) });
    assert.equal(pause.status, 409);
    for (const context of requests) {
      assert.deepEqual(getCurrentTools(context.messages).map(tool => tool.name).sort(), [...liveTools.filter(name => name !== "remote_bash"), "remote_swarm_board"].sort());
    }
  } finally {
    clearTimeout(deadline);
    release.resolve();
    await parent.inner.waitForIdle();
    while (parent.isRunning()) await tick();
  }
  assert.equal(results.length, 2);
  assert.deepEqual(getCurrentTools(leader.messages).map(tool => tool.name).sort(), [...liveTools, "remote_swarm_board", "remote_swarm_run"].sort());
  assert.match(getSystemMessageText(getCurrentSystemMessage(leader.messages)), /remote_swarm_run/);
  assert.match(JSON.stringify(awakened.messages.at(-1)), /recheck API/);
  assert.match(JSON.stringify(awakened.messages), /Review the checks/);
  assert.match(JSON.stringify(summary.messages.at(-1)), /second pass done/);
  const final = await (await snapshot()).json();
  assert.deepEqual(final.posts.filter(post => post.text === "check-in").map(post => post.from).sort(), ["api", "verifier"]);
  assert.match(JSON.stringify(summary.messages.at(-1)), /worker done/);
  assert.equal(await parent.send({ type: "get_last_assistant_text" }).then(r => r.text), "verified together");
  const persisted = await Promise.all([parent, ...children].map(s => readSessionInfo(s.sessionFile ?? s.path)));
  assert.equal(buildSessionTree(persisted)[0].children.length, 2);
  for (const item of persisted.slice(1)) {
    assert.equal(item.cwd, f.cwd);
    assert.equal(item.relation.status, "completed");
    const reopened = f.keep(await startRpcSession(item.id, item.path, f.dir));
    assert.equal(reopened.isCloudSession(), true);
    assert.deepEqual(reopened.inner.getActiveToolNames().sort(), liveTools.filter(name => name !== "remote_bash"));
    await assert.rejects(reopened.send({ type: "prompt", message: "/swarm start another team" }), /only take assignments/);
  }
  await assertRemoteSession(parent);
  let after;
  f.faux.setResponses([context => { after = context; return fauxAssistantMessage("normal turn"); }]);
  await parent.send({ type: "prompt", message: "What's next?" });
  await parent.inner.waitForIdle();
  while (parent.isRunning()) await tick();
  assert.deepEqual(getCurrentTools(after.messages).map(tool => tool.name).sort(), liveTools);
});

test("cloud /swarm: stopping the coordinator aborts member requests and restores the ordinary loadout", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const parent = f.keep(await startNew(f.cwd, { cloudTask: task, initialModel: selection }));
  const { cloudSwarmSnapshot } = await jiti.import("./cloud-swarm.ts");
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  f.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("remote_swarm_run", { members: [{ name: "api", task: "Review API" }] })], { stopReason: "toolUse" }),
    async (_, { signal }) => {
      signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      started.resolve();
      await cancelled.promise;
      return fauxAssistantMessage("stopped");
    },
  ]);
  await parent.send({ type: "prompt", message: "/swarm review" });
  await started.promise;
  await parent.send({ type: "abort" });
  await cancelled.promise;
  await parent.inner.waitForIdle();
  while (parent.isRunning()) await tick();
  const state = cloudSwarmSnapshot(parent.sessionId);
  assert.equal(state.active, false);
  assert.equal(state.members[0].status, "aborted");
  await assertRemoteSession(parent);
});

test("paused or missing bindings reject prompts before SDK admission, including outbox delivery", { timeout: 10000 }, async (t) => {
  const f = await fixture(t, { paused: true });
  const sdk = t.mock.method(AgentSession.prototype, "prompt", AgentSession.prototype.prompt);
  const wrapper = f.keep(await startNew(f.cwd, { cloudTask: task, initialModel: selection }));
  await assertRemoteSession(wrapper);
  for (const type of ["prompt", "steer", "follow_up"]) {
    await assert.rejects(wrapper.send({ type, message: "paused text" }), /cloud task is paused/);
  }
  const queued = await wrapper.send({ type: "queue_composer", message: "queued text" });
  await assert.rejects(wrapper.send({ type: "send_composer_message", id: queued.id }), /cloud task is paused/);
  assert.equal(sdk.mock.callCount(), 0);
  await f.setPaused(false);
  f.faux.setResponses([fauxAssistantMessage("resumed")]);
  await wrapper.send({ type: "send_composer_message", id: queued.id });
  await wrapper.inner.waitForIdle();
  while (wrapper.isRunning()) await tick();
  assert.equal(sdk.mock.callCount(), 1);
  await rm(f.bindingPath);
  await assert.rejects(wrapper.send({ type: "prompt", message: "binding gone" }), /invalid cloud task binding/);
  assert.equal(sdk.mock.callCount(), 1);
});

test("SDK dispatches the renamed bridge handler, not a colliding built-in", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const services = await createCloudSessionServices(f.cwd, f.agentDir);
  const calls = [];
  const read = defineTool({ name: "read", label: "read", description: "Fixture bridge", parameters: Type.Object({ path: Type.String() }),
    async execute(_id, args) {
      calls.push(args.path);
      return { content: [{ type: "text", text: "bridge response" }], details: {} };
    },
  });
  const { session } = await createCloudAgentSession({ services, sessionManager: SessionManager.inMemory(f.cwd), model: f.faux.getModel() }, [read]);
  t.after(() => session.dispose());
  f.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("remote_read", { path: "src/example.txt" }), fauxToolCall("read", { path: "AGENTS.md" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("Read remotely");
  assert.deepEqual(calls, ["src/example.txt"]);
  const results = session.messages.filter((message) => message.role === "toolResult");
  assert.equal(results.find((result) => result.toolName === "remote_read").content[0].text, "bridge response");
  assert.equal(results.find((result) => result.toolName === "read").isError, true);
});
