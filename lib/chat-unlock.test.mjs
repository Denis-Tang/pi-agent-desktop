import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

test("folder identity alone gives fresh and persisted chats full access, even on a LAN host", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-chat-agent-")));
  const agentDir = join(root, "agent");
  const chats = join(agentDir, "chats");
  const env = { HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: agentDir, PI_WEB_HOSTNAME: "0.0.0.0" };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const wrappers = [];
  t.after(async () => {
    for (const session of wrappers) if (session.isAlive()) await session.shutdown();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(agentDir, "agents"), { recursive: true });
  await mkdir(chats);
  await writeFile(join(agentDir, "agents", "settings.json"), JSON.stringify({ builtInEnabled: true }));
  await writeFile(join(agentDir, "AGENTS.md"), "GLOBAL_CHAT_RULE");
  await writeFile(join(chats, "AGENTS.md"), "ANCESTOR_CHAT_RULE");
  const faux = fauxProvider({ models: [{ id: "chat-test" }] });
  const create = ModelRuntime.create;
  t.mock.method(ModelRuntime, "create", async (...args) => {
    const runtime = await create.apply(ModelRuntime, args);
    runtime.registerNativeProvider(faux.provider);
    return runtime;
  });
  const { startRpcSession, getRpcSession } = await createJiti(import.meta.url).import("./rpc-manager.ts");
  async function open(cwd, prior) {
    const { session } = await startRpcSession(prior?.sessionId ?? `__new__${randomUUID()}`, prior?.sessionFile ?? "", cwd);
    wrappers.push(session);
    await session.waitUntilReady();
    return session;
  }
  function checkAgent(session) {
    const names = session.inner.getActiveToolNames();
    for (const name of ["read", "write", "edit", "bash", "Agent", "get_subagent_result", "steer_subagent"]) {
      assert.ok(names.includes(name), `${name} missing from ${names}`);
    }
    assert.ok(!names.includes("save_to_downloads"));
  }

  let chat = await open(chats);
  assert.equal(dirname(chat.cwd), chats);
  checkAgent(chat);
  await chat.inner.setModel(faux.getModel("chat-test"));
  const outside = join(root, "outside.txt");
  const call = (name, args) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
  let request;
  faux.setResponses([
    call("write", { path: outside, content: "outside the chat" }),
    call("read", { path: outside }),
    (context) => {
      request = context;
      return fauxAssistantMessage([fauxText("done")]);
    },
  ]);
  await chat.inner.prompt("Use the file tools.");
  assert.equal(await readFile(outside, "utf8"), "outside the chat");
  assert.ok(request.messages.some((m) => m.role === "toolResult" && m.toolName === "read" && m.content[0].text === "outside the chat"));
  const prompt = getCurrentSystemPrompt(request.messages);
  assert.match(prompt, /GLOBAL_CHAT_RULE/);
  assert.doesNotMatch(prompt, /ANCESTOR_CHAT_RULE/);
  assert.match(prompt, /you have a shell/);
  assert.ok(prompt.includes(chat.cwd.replaceAll("\\", "/")));

  // Exercise direct shell admission without starting a subprocess.
  const bash = t.mock.method(chat.inner, "executeBash", async () => ({ exitCode: 0 }));
  for (const excludeFromContext of [false, true]) {
    await chat.send({ type: "bash", command: "echo ok", excludeFromContext });
  }
  assert.deepEqual(bash.mock.calls.map(({ arguments: args }) => [args[0], args[2].excludeFromContext]),
    [["echo ok", false], ["echo ok", true]]);
  bash.mock.restore();

  // Record an old branch that only exposed read and a stale project preset.
  chat.inner.setActiveToolsByName(["read"]);
  faux.setResponses([fauxAssistantMessage([fauxText("old loadout")])]);
  await chat.inner.prompt("Record limited tools.");
  chat.inner.sessionManager.appendCustomEntry("pi-web:tool-selection", { version: 1, tools: ["read"] });
  for (const unlocked of [false, true]) {
    chat.inner.sessionManager.appendCustomEntry("pi-web:chat-unlock", { version: 1, unlocked });
    await chat.shutdown();
    chat = await open(undefined, chat);
    checkAgent(chat);
    await assert.rejects(chat.send({ type: "set_tools", toolNames: [] }), /Tool presets/);
  }

  // A stale read-only project pin must not prevent a write-capable background child.
  await chat.inner.setModel(faux.getModel("chat-test"));
  faux.setResponses(["child report", "parent received"].map((text) => fauxAssistantMessage([fauxText(text)])));
  const delegated = await chat.inner.getToolDefinition("Agent").execute(
    "delegate", { description: "Background check", prompt: "Report back.", run_in_background: true },
    undefined, undefined, { sessionManager: chat.inner.sessionManager },
  );
  const child = getRpcSession(delegated.details.sessionId);
  assert.ok(child);
  wrappers.push(child);
  assert.equal(child.cwd, chat.cwd);
  assert.ok(child.inner.getActiveToolNames().includes("write"));
  assert.ok(!child.inner.getActiveToolNames().includes("Agent"));
  const reports = () => chat.inner.sessionManager.getEntries().filter((e) => e.customType === "pi-web:subagent-notification");
  const deadline = Date.now() + 5000;
  while (reports().length === 0 || chat.isRunning()) {
    assert.ok(Date.now() < deadline, "background completion did not reach the parent");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(reports().length, 1);
  assert.match(JSON.stringify(reports()[0]), /child report/);

  // With the built-in disabled, the user's delegation extension can supply Agent.
  await writeFile(join(agentDir, "agents", "settings.json"), JSON.stringify({ builtInEnabled: false }));
  await mkdir(join(agentDir, "extensions"));
  await writeFile(join(agentDir, "extensions", "delegate.ts"), `export default function (pi) {
    pi.registerTool({ name: "Agent", label: "Delegate", description: "Test delegation",
      parameters: { type: "object", properties: {} }, async execute() { return { content: [] }; } });
  }`);
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["read", "powershell", "edit", "write"] }));
  const thirdParty = await open(chats);
  if (process.platform === "win32") {
    assert.ok(thirdParty.inner.getActiveToolNames().includes("powershell"));
    assert.ok(!thirdParty.inner.getActiveToolNames().includes("bash"));
  }
  assert.ok(thirdParty.inner.getActiveToolNames().includes("Agent"));
  assert.equal(thirdParty.inner.getToolDefinition("Agent").description, "Test delegation");
  assert.ok(!thirdParty.inner.getActiveToolNames().includes("steer_subagent"));

  const legacy = await open(join(agentDir, "chat-workspace"));
  assert.deepEqual(legacy.inner.resourceLoader.getAgentsFiles().agentsFiles, []);
  const names = legacy.inner.getActiveToolNames();
  assert.ok(names.includes("read"));
  for (const name of ["bash", "powershell", "write", "Agent", "save_to_downloads"]) assert.ok(!names.includes(name));
  await assert.rejects(legacy.send({ type: "bash", command: "echo blocked" }), /legacy chats/);

  // Even an old record cannot upgrade a shared-cwd chat. Only local legacy file grants return.
  await legacy.inner.setModel(faux.getModel("chat-test"));
  faux.setResponses([fauxAssistantMessage([fauxText("legacy")])]);
  await legacy.inner.prompt("Persist this shared-cwd chat.");
  legacy.inner.sessionManager.appendCustomEntry("pi-web:chat-unlock", { version: 1, unlocked: true });
  await legacy.shutdown();
  process.env.PI_WEB_HOSTNAME = "localhost";
  const localLegacy = await open(undefined, legacy);
  const localTools = localLegacy.inner.getActiveToolNames();
  assert.ok(localTools.includes("save_to_downloads"));
  for (const name of ["bash", "powershell", "write", "Agent"]) assert.ok(!localTools.includes(name));
  await assert.rejects(localLegacy.send({ type: "bash", command: "echo blocked" }), /legacy chats/);
});
