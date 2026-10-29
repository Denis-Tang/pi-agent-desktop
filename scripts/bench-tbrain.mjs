// Local pilot: node scripts/bench-tbrain.mjs <scratch-dir> <Tbrain-source> [--live]
// --live uses the existing Ollama credential through Pi's ModelRuntime, never copies it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const root = resolve(process.argv[2]);
const tbrain = resolve(process.argv[3]);
const python = join(tbrain, ".venv", "Scripts", "python.exe");
const env = { ...process.env, TBRAIN_HOME: join(root, "tbrain-home"), PYTHONUTF8: "1" };
const cli = join(process.env.LOCALAPPDATA, "Programs", "Tbrain", "bin", "tbrain.cmd");
mkdirSync(root, { recursive: true });

// Exercise actual lifecycle hooks + CLI without sending any model requests.
if (process.argv.includes("--ipc")) {
  process.env.TBRAIN_HOME = env.TBRAIN_HOME;
  process.env.TBRAIN_ENTRY = cli;
  const extension = resolve(process.argv[process.argv.indexOf("--ipc") + 1]);
  const { default: register } = await createJiti(import.meta.url, { alias: { typebox: fileURLToPath(import.meta.resolve("typebox")) } }).import(extension);
  const hooks = {}, tools = {};
  register({ on: (name, fn) => { hooks[name] = fn; }, registerTool: (tool) => { tools[tool.name] = tool; }, sendMessage() {} });
  const id = crypto.randomUUID();
  const cwd = join(root, "work", "pi");
  const ctx = { cwd, sessionManager: { getSessionId: () => id, getSessionFile: () => "" }, getContextUsage: () => undefined };
  await hooks.session_start({}, ctx);
  const rows = [];
  for (let index = 0; index < 3; index++) {
    const lag = monitorEventLoopDelay({ resolution: 10 });
    lag.enable();
    await new Promise((done) => setTimeout(done, 20));
    const start = performance.now();
    await hooks.input({ text: "查询代码质量修复提交号" }, ctx);
    await hooks.before_agent_start();
    const result = await tools.tbrain_search.execute("search", { query: "代码质量修复的提交号" }, null, null, ctx);
    assert.equal(result.details.ok, true);
    await hooks.agent_end({}, ctx);
    await new Promise((done) => setTimeout(done, 20));
    rows.push({ elapsedMs: Math.round(performance.now() - start), eventLoopMaxMs: Math.round(lag.max / 1e6) });
    lag.disable();
  }
  await hooks.session_shutdown({}, ctx);
  console.log(JSON.stringify({ extension, rows }));
  process.exit(0);
}

function run(command, args, input, options = {}) {
  return new Promise((accept, reject) => {
    const child = spawn(command, args, { env, windowsHide: true, ...options });
    let stdout = "", stderr = "";
    child.stdout.on("data", (part) => { stdout += part; });
    child.stderr.on("data", (part) => { stderr += part; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? accept(stdout) : reject(new Error(stderr || stdout)));
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

if (!existsSync(join(root, "corpus.json"))) {
  await run(python, ["scripts/bench-tbrain.py", root, tbrain, "seed"]);
}
const retrieval = JSON.parse(await run(python, ["scripts/bench-tbrain.py", root, tbrain, "search"]));
const positives = retrieval.rows.filter((row) => row.gold.length);
const negatives = retrieval.rows.filter((row) => !row.gold.length);
const retrievalScore = {
  notes: 16, answerable: positives.length, unanswerable: negatives.length,
  hitAt5: positives.filter((row) => row.gold.some((key) => row.hits.includes(key))).length / positives.length,
  recallAt5: positives.reduce((sum, row) => sum + row.gold.filter((key) => row.hits.includes(key)).length / row.gold.length, 0) / positives.length,
  noAnswerFalsePositive: negatives.filter((row) => row.hits.length).length / negatives.length,
};
writeFileSync(join(root, "retrieval.json"), JSON.stringify({ ...retrieval, score: retrievalScore }, null, 2));
console.log(JSON.stringify({ retrieval: retrievalScore }));
if (!process.argv.includes("--live")) process.exit(0);

const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const jiti = createJiti(import.meta.url, { alias: { "@": resolve(".") } });
const { AgentSessionWrapper } = await jiti.import("../lib/rpc-manager.ts");
const runtime = await ModelRuntime.create({ refreshOnCreate: false });
const model = (await runtime.getAvailable()).find((item) => item.provider === "Ollama" && item.id === "deepseek-v4.1-flash");
assert.ok(model, "Ollama/deepseek-v4.1-flash is unavailable");
process.env.TBRAIN_HOME = env.TBRAIN_HOME;
process.env.TBRAIN_ENTRY = cli;
const records = [];
let requests = 0;

async function open(name, memory) {
  const cwd = join(root, "work", "pi");
  const agentDir = join(root, "pi-agent");
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: memory ? [join(process.env.USERPROFILE, ".pi", "agent", "extensions", "tbrain.ts")] : [],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime, model,
    sessionManager: SessionManager.create(cwd, join(root, "pi-sessions")), thinkingLevel: "off",
    tools: memory ? ["tbrain_bootstrap", "tbrain_search", "tbrain_save", "tbrain_resume"] : [],
  });
  const row = { name, sessionId: session.sessionId, memory, turns: [], tools: [], messages: [] };
  const originalStream = session.agent.streamFunction;
  session.agent.streamFunction = (selectedModel, context, options) => {
    assert.ok(requests < 20, "Paid-request budget reached");
    requests++;
    return originalStream(selectedModel, context, { ...options, maxTokens: 512 });
  };
  const wrapper = new AgentSessionWrapper(session);
  wrapper.onEvent((event) => {
    if (event.type === "message_end" && event.message?.role === "assistant") {
      row.messages.push({ stopReason: event.message.stopReason, error: event.message.errorMessage, usage: event.message.usage,
        text: event.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n") });
    }
    if (event.type === "tool_execution_end") row.tools.push({ name: event.toolName, isError: event.isError, ok: event.result?.details?.ok });
  });
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  return { session, wrapper, row };
}

async function turn(handle, message) {
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  await new Promise((done) => setTimeout(done, 20));
  const start = performance.now();
  let finish;
  const complete = new Promise((done) => { finish = done; });
  const unsubscribe = handle.wrapper.onEvent((event) => { if (event.type === "prompt_done") finish(); });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void handle.wrapper.send({ type: "abort" }); finish(); }, 90_000);
  try {
    await handle.wrapper.send({ type: "prompt", message });
    await complete;
    await new Promise((done) => setTimeout(done, 20));
    handle.row.turns.push({ elapsedMs: Math.round(performance.now() - start), eventLoopMaxMs: Math.round(lag.max / 1e6), runningAfter: handle.wrapper.isRunning(), timedOut });
    assert.ok(!timedOut, "Turn exceeded the benchmark deadline");
  } finally { clearTimeout(timer); unsubscribe(); lag.disable(); }
}

async function close(handle) {
  await handle.wrapper.shutdown();
  records.push(handle.row);
  writeFileSync(join(root, "live.json"), JSON.stringify({ provider: model.provider, model: model.id, requests, records }, null, 2));
  console.log(JSON.stringify({ name: handle.row.name, turns: handle.row.turns, tools: handle.row.tools,
    answer: handle.row.messages.at(-1)?.text, errors: handle.row.messages.filter((m) => m.stopReason === "error").map((m) => m.error) }));
}

const question = "只根据本项目此前保存的历史回答，不能按常识猜。若有Tbrain先检索‘代码质量修复 提交号 任务限时 项目分组’，必要时再查。只返回JSON，4个键：commit（稳定性修复提交号）、deadline（限时覆盖的准备阶段）、group（Windows项目分组键）、rename（活跃会话改名写入入口）。没有历史依据就填unknown，不修改文件或记忆。";
for (const [name, memory] of [["no-memory-1", false], ["tbrain-1", true], ["tbrain-2", true], ["no-memory-2", false]]) {
  const handle = await open(name, memory);
  try { await turn(handle, question); } finally { await close(handle); }
  assert.ok(!handle.row.messages.some((m) => m.stopReason === "error"), "Stop after a model error; no automatic retries");
}
const marker = "HANDOFF-" + crypto.randomUUID().slice(0, 8);
const producer = await open("save-producer", true);
try {
  await turn(producer, `隔离基准任务：交接代号是${marker}，目标是测Pi与Tbrain最小闭环。暂不调用工具，只回复收到。`);
  await turn(producer, "本任务下一步是运行12题召回基准并核对逐题答案；仍只回复收到，不调用工具。");
  await turn(producer, `阶段完成。调用tbrain_save，保存decision一条‘本次隔离基准交接代号是${marker} | 用于验证跨会话接续’，next_step为‘运行12题召回基准并核对逐题答案’。确认ok=true后只回复SAVED。`);
} finally { await close(producer); }
const receiver = await open("resume-receiver", true);
try {
  await turn(receiver, `调用tbrain_resume接续pi:${producer.session.sessionId}，然后只返回JSON：marker为交接代号，next为下一步。不能猜测。`);
} finally { await close(receiver); }
const checks = {
  producerSaved: producer.row.tools.some((tool) => tool.name === "tbrain_save" && tool.ok === true),
  receiverResumed: receiver.row.tools.some((tool) => tool.name === "tbrain_resume" && tool.ok === true),
  crossSessionMarker: receiver.row.messages.at(-1)?.text.includes(marker) ?? false,
};
writeFileSync(join(root, "live.json"), JSON.stringify({ provider: model.provider, model: model.id, requests, checks, records }, null, 2));
console.log(JSON.stringify({ requests, checks }));
