import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "test-results/worker-chat");
await mkdir(output, { recursive: true });
const bundle = await build({
  absWorkingDir: root, entryPoints: ["e2e/fixtures/worker-chat/app.tsx"], bundle: true,
  format: "esm", splitting: true, outdir: output, write: false, jsx: "automatic",
  alias: { "next/navigation": "./e2e/fixtures/worker-chat/navigation.mjs" },
  define: { "process.env": "{}", "process.env.NODE_ENV": '"production"' },
});
const scripts = new Map(bundle.outputFiles.map((file) => ["/" + basename(file.path), file.contents]));
const raw = (await Promise.all(["globals", "settings", "native-theme"].map((name) => readFile(join(root, `app/${name}.css`), "utf8")))).join("\n");
const { css } = await postcss([tailwind({ optimize: false })]).process(raw.replace(/^@import "@xterm.*;$/m, ""), { from: join(root, "app/globals.css") });
const server = createServer((req, res) => {
  if (req.url.startsWith("/api/agent/") && req.url.includes("/events")) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    const channel = req.url.includes("running/events") ? "running" : "session";
    streams.set(channel, res);
    res.on("close", () => { if (streams.get(channel) === res) streams.delete(channel); });
    emit(channel, channel === "running" ? runningFrame() : { type: "connected", epoch: "test", seq: 0, running });
    return;
  }
  if (scripts.has(req.url)) return res.writeHead(200, { "Content-Type": "application/javascript" }).end(scripts.get(req.url));
  if (req.url === "/style.css") return res.writeHead(200, { "Content-Type": "text/css" }).end(css);
  res.writeHead(200, { "Content-Type": "text/html" }).end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><body><script type="module" src="/app.js"></script>');
});

const streams = new Map();
const emit = (channel, frame) => streams.get(channel)?.write(`data: ${JSON.stringify(frame)}\n\n`);
const serverId = "10000000-0000-4000-8000-000000000001";
const taskId = "20000000-0000-4000-8000-000000000002";
const id = `worker.${serverId}.${taskId}`;
let running, offline, outdated, mirrorOffline = false;
const runningFrame = () => ({ type: "running", runningSessionIds: running ? [id] : [], sessionListVersion: running ? 1 : 2 });
const title = "检查图片导出";
const assistant = { role: "assistant", provider: "demo", model: "vision", timestamp: Date.now() - 40000, stopReason: "stop" };
const liveTime = Date.now();
const delta = "正在验证导出尺寸";
const messages = [
  { role: "user", content: "请检查图片导出流程，验证预览尺寸。", timestamp: Date.now() - 60000 },
  { ...assistant, stopReason: "toolUse", content: [
    { type: "text", text: "我会先查看导出脚本。" },
    { type: "toolCall", toolCallId: "call1", toolName: "read", input: { path: "src/export.ts" } },
  ] },
  { role: "toolResult", toolName: "read", toolCallId: "call1", content: [{ type: "text", text: "export const size = 1024;" }], timestamp: Date.now() - 30000 },
  { ...assistant, timestamp: Date.now() - 20000, content: [{ type: "text", text: "导出脚本将图片宽度设为 1024 像素。" }] },
  { role: "user", content: "再检查缩略图。", timestamp: Date.now() - 10000 },
];
let browser;
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined),
    args: ["--disable-background-networking"] });
  for (const theme of ["light", "dark"]) for (const width of [1280, 400]) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, colorScheme: theme, reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    const errors = [], commands = [], actions = [];
    page.on("pageerror", error => { console.error(error); errors.push(error.message); });
    const ctrlEnter = theme === "light" && width === 1280;
    await page.addInitScript((ctrlEnter) => {
      localStorage.setItem("pi-locale", "zh-CN");
      if (ctrlEnter) localStorage.setItem("pi-enter-send-mode", "ctrlEnter");
    }, ctrlEnter);
    running = true;
    offline = outdated = false;
    let streamingCapable = true;
    let persisted = false, reject = false, created, readConflict, startRequest;
    let remembered = false;
    await page.route("**/*", route => {
      const req = route.request();
      const { origin, pathname } = new URL(req.url());
      if (origin !== base) { errors.push("external request"); return route.abort(); }
      if (!pathname.startsWith("/api/") || pathname.endsWith("/events")) return route.continue();
      const reply = json => route.fulfill({ json });
      const worker = { serverId, taskId, serverName: "工作室", repo: "studio/gallery", branch: "fix/export", base: "main",
        model: "demo/vision", state: running ? "running" : "stopped", offline, workerOutdated: outdated, streamingCapable };
      const now = new Date().toISOString();
      const info = { id, source: "worker", worker, name: title, created: now, modified: now, firstMessage: title,
        messageCount: messages.length, path: "", cwd: `D:/fixture/pi-web/cloud/${serverId}/repos/studio/gallery` };
      if (pathname === "/api/cwd/validate") return reply({ cwd: "D:/project", workspaceKind: "project" });
      if (pathname === "/api/chat-workspace") return reply({ cwd: "D:/fixture/chats" });
      if (pathname === "/api/cloud/sessions") errors.push("Worker must not open a Debian session");
      if (pathname === "/api/cloud/repos") return reply({ repos: ["studio/new"], hasMore: false });
      if (created && pathname.startsWith(`/api/sessions/worker.${serverId}.${created.id}`)) {
        if (!remembered) errors.push("session opened before the local task summary was written");
        if (pathname.endsWith("/state")) return reply({ running: true, state: { isStreaming: true } });
        return reply({ sessionId: `worker.${serverId}.${created.id}`, tree: [], leafId: null,
          worker: { ...worker, taskId: created.id, repo: created.repo, state: "starting" },
          context: { messages: [], entryIds: [], hasMore: false, oldestEntryId: null, model: null } });
      }
      if (pathname === "/api/sessions") {
        const project = { id: "30000000-0000-4000-8000-000000000003", name: "本地测试", cwd: "D:/project", path: "",
          created: now, modified: now, firstMessage: "本地测试", messageCount: 1, workspaceKind: "project" };
        return reply({ sessions: [info, project], chatWorkspaceCwd: "D:/fixture/chats", ...runningFrame() });
      }
      const live = { ...assistant, timestamp: liveTime, content: [{ type: "text", text: delta }] };
      if (pathname === `/api/sessions/${id}`) {
        if (readConflict) return route.fulfill({ status: 409, json: { code: readConflict, error: "Unsupported" } });
        const history = persisted ? [...messages, live] : messages;
        // The transcript may still describe the previous running state after
        // the live channel and sidebar report completion. Stop must still unlock.
        return reply({ sessionId: id, info, worker: { ...worker, state: "running" }, offline: offline || mirrorOffline, tree: [], leafId: null, totalActiveMs: 0,
          context: { messages: history, entryIds: history.map((_, i) => String(i)), hasMore: false, oldestEntryId: null, model: null } });
      }
      const state = { isStreaming: running, isRunning: running, isPromptRunning: running };
      if (pathname === `/api/sessions/${id}/state` || (pathname === `/api/agent/${id}` && req.method() === "GET")) return reply({ running, state });
      if (pathname === `/api/agent/${id}`) {
        const cmd = req.postDataJSON();
        commands.push(cmd);
        if (cmd.type === "abort") {
          running = false;
          emit("running", runningFrame());
          for (const type of ["agent_end", "agent_settled", "prompt_done"]) emit("session", { type, aborted: true });
        }
        if (reject && cmd.type === "prompt") return route.fulfill({ status: 409, json: {
          code: reject, error: "Unsupported", ...(reject === "prompt_rejected" ? { accepted: false } : {}),
        } });
        return reply({ success: true, data: cmd.type === "get_state" ? state : null });
      }
      if (pathname === "/api/cloud/servers") return reply({ revision: "1", servers: [{ id: serverId, name: "工作室", sshHost: "fixture", enabled: true }] });
      if (pathname === "/api/cloud/worker") {
        const { action } = req.postDataJSON();
        actions.push(action);
        const task = { ...worker, id: taskId, output: "" };
        if (action === "start") {
          startRequest = req.postDataJSON();
          created = { ...task, ...startRequest, base: startRequest.base || "develop", branch: "pi/test", state: "starting" };
          return reply(created);
        }
        return reply({ probe: { installed: true, github: false, authorized: true, models: [worker.model], version: outdated ? "0.2.0" : streamingCapable ? "0.7.0" : "0.5.0" },
          list: { tasks: [task] }, status: task }[action]);
      }
      if (pathname === "/api/models") return reply({ models: {}, modelList: [] });
      if (pathname === "/api/cloud/deliveries") {
        if (created && req.method() === "POST" && req.postDataJSON().action === "remember") {
          return new Promise(resolve => setTimeout(resolve, 150)).then(() => {
            remembered = req.postDataJSON().tasks.some(task => task.id === created.id);
            return reply({ ok: true });
          });
        }
        return reply({ deliveries: [], syncing: false, offline });
      }
      return reply({});
    });
    const shot = async name => {
      await page.mouse.move(1, 1);
      await page.screenshot({ path: join(output, `${theme}-${width}-${name}.png`) });
    };
    try {
      await page.goto(base);
      const show = page.getByLabel("显示侧边栏");
      if (await show.isVisible()) await show.click();
      const group = page.locator("[data-worker]");
      await group.getByText("studio/gallery · 工作室").waitFor();
      await group.locator(".session-running-spinner").first().waitFor();
      await shot("sidebar");
      await group.locator(".session-item-title").click();
      const chat = page.locator(".chat-window");
      await chat.getByText("再检查缩略图。").waitFor();
      await chat.getByText(/导出脚本将图片宽度/).waitFor();
      const processToggle = chat.locator(".process-details-trigger").first();
      if (await processToggle.getAttribute("aria-expanded") === "false") await processToggle.click();
      await chat.getByText(/export\.ts/).first().waitFor();
      await chat.locator(".worker-composer [data-action=stop]").waitFor();
      assert.ok(streams.has("session"));
      emit("session", { type: "message_start", message: { ...assistant, timestamp: liveTime, content: [] } });
      emit("session", { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
      emit("session", { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });
      await chat.getByText(delta).waitFor();
      await shot("running");
      emit("session", { type: "message_end", message: { ...assistant, timestamp: liveTime, content: [{ type: "text", text: delta }] } });
      persisted = true;
      await page.reload();
      await chat.getByText(delta).waitFor();
      assert.equal(await chat.getByText(delta).count(), 1);
      const input = chat.locator(".worker-editor textarea");
      await input.fill("继续检查");
      const connection = streams.get("session");
      const postPrompt = async (submit, behavior) => {
        await Promise.all([
          page.waitForResponse(res => res.url().endsWith(`/api/agent/${id}`) && res.request().method() === "POST"
            && res.request().postDataJSON().streamingBehavior === behavior),
          submit(),
        ]);
        assert.equal(commands.at(-1).streamingBehavior, behavior);
      };
      const send = chat.locator("[data-action=steer]");
      const stop = chat.locator("[data-action=stop]");
      await send.waitFor();
      assert.equal(await chat.locator(".worker-composer [data-action]").count(), 1);
      await shot("streaming-send");
      await postPrompt(() => width > 400 ? input.press(ctrlEnter ? "Control+Enter" : "Enter") : send.click(), "steer");
      await stop.waitFor();
      await input.fill("完成后检查工作路径");
      await postPrompt(() => width > 400 ? input.press(ctrlEnter ? "Control+Alt+Enter" : "Alt+Enter") : send.click({ modifiers: ["Alt"] }), "followUp");
      await stop.waitFor();
      assert.equal(streams.get("session"), connection);
      reject = "prompt_rejected";
      await input.fill("继续检查");
      await postPrompt(() => send.click(), "steer");
      // Wait for the real debounced draft store before reloading to clear the notification.
      await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.value === "继续检查", `pi-chat-draft-v2:${id}`);
      reject = false;
      if (ctrlEnter) streamingCapable = false;
      await page.reload();
      await (streamingCapable ? send : stop).waitFor();
      assert.equal(await input.inputValue(), "继续检查");
      if (streamingCapable) await input.fill("");
      else {
        await input.press("Control+Enter");
        assert.equal(commands.filter(cmd => cmd.type === "prompt").length, 3, "old Worker keeps the draft without sending it");
        assert.equal(await send.count(), 0);
      }
      await stop.click();
      await chat.locator("[data-action=send]").waitFor();
      assert.equal(await input.inputValue(), streamingCapable ? "" : "继续检查");
      if (streamingCapable) await input.fill("继续检查");
      await chat.getByText("改动与 PR").click();
      await page.locator(".worker-session-detail .worker-task-review").waitFor();
      await shot("detail");
      // One checkout metadata read on opening Changes, not a second run poller.
      assert.equal(actions.filter(action => action === "status").length, 1);
      await page.locator(".right-panel-tab-strip button").last().click();
      reject = "worker_session";
      await chat.locator("[data-action=send]").click();
      await chat.getByText("云端会话不支持此操作。").waitFor();
      assert.equal(await input.inputValue(), "继续检查");
      reject = false;
      await input.fill("!echo disabled");
      assert.ok(await chat.locator("[data-action=send]").isDisabled());
      await input.fill("@src");
      assert.equal(await chat.locator(".app-menu").count(), 0);
      await input.fill("");
      await chat.locator('input[type="file"]').setInputFiles(Array.from({ length: 11 }, (_, i) => ({
        name: i + ".png", mimeType: "image/png", buffer: Buffer.from("a"),
      })));
      await chat.getByText(/最多 10 张.*10 MiB.*20 MiB/).waitFor();
      assert.equal(await chat.locator(".worker-images img").count(), 0);
      await input.evaluate(node => {
        const clipboardData = new DataTransfer();
        const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), c => c.charCodeAt(0));
        clipboardData.items.add(new File([bytes], "sample.png", { type: "image/png" }));
        node.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
      });
      await chat.locator(".worker-images img").waitFor();
      await Promise.all([
        page.waitForResponse(res => res.url().endsWith(`/api/agent/${id}`) && res.request().method() === "POST" && res.ok()),
        chat.locator("[data-action=send]").click(),
      ]);
      assert.equal(commands.filter(c => c.type === "prompt").at(-1).images[0].mimeType, "image/png");
      if (width > 400 && theme === "light") {
        mirrorOffline = true;
        await page.reload();
        await chat.getByText(/已切换为离线查看/).waitFor();
        mirrorOffline = false;
        await input.waitFor({ timeout: 12000 });
      }
      offline = true;
      await page.reload();
      await chat.getByText(/已切换为离线查看/).waitFor();
      assert.equal(await input.count(), 0);
      await shot("offline");
      await chat.getByText("成果", { exact: true }).click();
      await page.locator(".worker-session-detail .cloud-deliveries").waitFor();
      assert.equal(await page.locator(".worker-session-detail textarea").count(), 0);
      offline = false;
      outdated = true;
      await page.reload();
      await page.locator(".worker-task-panel").waitFor();
      await page.getByText(/部署 Worker 0.3.0/).waitFor();
      assert.equal(await chat.count(), 0);
      assert.equal(commands.filter(cmd => cmd.type === "prompt" && !cmd.streamingBehavior).length, 2);
      assert.equal(commands.filter(cmd => cmd.streamingBehavior).length, 3);
      assert.ok(commands.every(cmd => ["get_state", "abort", "prompt"].includes(cmd.type)));
      if (width === 1280 && theme === "light") {
        outdated = false;
        readConflict = "worker_session";
        await page.reload();
        await page.getByText("云端会话不支持此操作。").waitFor();
        readConflict = "worker_outdated";
        await page.reload();
        await page.getByText(/部署 Worker 0.3.0/).waitFor();
        readConflict = undefined;
        reject = "worker_outdated";
        await page.reload();
        await input.fill("检查版本");
        await chat.locator("[data-action=send]").click();
        await page.getByText(/部署 Worker 0.3.0/).waitFor();
        reject = false;
        await page.goto(base + "/?cwd=D%3A%2Fproject");
        const bar = page.locator(".composer-location-bar");
        const local = page.locator(".chat-composer textarea");
        const projectMenu = page.getByRole("menu", { name: "项目", exact: true });
        await local.fill("项目草稿");
        await bar.getByRole("button", { name: "项目: project" }).click();
        await projectMenu.getByRole("menuitemradio", { name: "不选项目" }).click();
        const standalone = bar.getByRole("button", { name: "项目: 不选项目" });
        await standalone.waitFor();
        assert.equal(await bar.locator("button").count(), 2);
        assert.equal(await local.inputValue(), "");
        await local.fill("独立草稿");
        await standalone.click();
        await projectMenu.getByRole("menuitemradio", { name: "project", exact: true }).click();
        await bar.getByRole("button", { name: "项目: project" }).waitFor();
        assert.equal(await local.inputValue(), "项目草稿");
        await bar.getByRole("button", { name: "工作位置: 本机" }).click();
        const menu = page.getByRole("menu", { name: "工作位置" });
        const remote = menu.locator('[role="menuitemradio"][title="工作室"]');
        await remote.click({ trial: true });
        assert.equal(await menu.getByRole("menuitemradio").count(), 2);
        assert.match(await remote.innerText(), /网络服务器/);
        await remote.click();
        await bar.getByRole("button", { name: "项目: 不选项目" }).click();
        await page.getByRole("menuitem", { name: "GitHub 仓库" }).click();
        await page.getByRole("searchbox", { name: /搜索 GitHub/ }).fill("studio/new");
        await page.getByRole("menuitemradio", { name: "studio/new" }).click();
        await bar.getByRole("button", { name: "分支: 仓库默认" }).waitFor();
        const composer = page.locator(".composer-remote-preview");
        await composer.locator("textarea").fill("验证新建任务");
        await shot("remote-start");
        await composer.locator("[data-action=send]").click();
        await chat.locator(".worker-session-bar").getByText(/studio\/new/).waitFor();
        assert.equal(new URL(page.url()).searchParams.get("session"), `worker.${serverId}.${created.id}`);
        assert.equal(actions.filter(action => action === "start").length, 1);
        assert.deepEqual(startRequest, { serverId, action: "start", id: created.id, repo: "studio/new", base: "", model: "demo/vision", prompt: "验证新建任务" });
        await page.locator("[data-worker] .session-item-title").filter({ hasText: "验证新建任务" }).waitFor();
      }
      assert.deepEqual(errors, []);
      console.log("PASS", theme, width);
    } catch (e) {
      console.log((await page.locator("body").innerText()).slice(0, 700), actions, commands.map(cmd => cmd.type));
      throw e;
    } finally { await page.close(); }
  }
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
}
