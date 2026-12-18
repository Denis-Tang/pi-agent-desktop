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
const output = join(root, "test-results/worker-projects");
await mkdir(output, { recursive: true });
const bundle = await build({
  absWorkingDir: root, entryPoints: { app: "e2e/fixtures/worker-chat/app.tsx", settings: "e2e/servers-settings.fixture.tsx" }, bundle: true,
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
  res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><body><div id="root"></div><script type="module" src="/${req.url === "/settings" ? "settings" : "app"}.js"></script>`);
});

const streams = new Map();
const emit = (channel, frame) => streams.get(channel)?.write(`data: ${JSON.stringify(frame)}\n\n`);
const serverId = "10000000-0000-4000-8000-000000000001";
const taskId = "20000000-0000-4000-8000-000000000002";
const id = `worker.${serverId}.${taskId}`;
const running = false;
const runningFrame = () => ({ type: "running", runningSessionIds: [], sessionListVersion: 1 });
const repo = "studio/gallery";
const now = new Date().toISOString();
const title = "检查图片导出";
const messages = [{ role: "user", content: title, timestamp: Date.now() }];
let browser;
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined),
    args: ["--disable-background-networking"] });
  for (const theme of ["light", "dark"]) for (const width of [1280, 400]) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, colorScheme: theme, reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    const errors = [], requests = [];
    page.on("pageerror", error => { errors.push(error.message); console.error(error); });
    await page.addInitScript(theme => {
      localStorage.setItem("pi-locale", "zh-CN");
      localStorage.setItem("pi-theme", theme);
    }, theme);
    let ready;
    const wait = new Promise(resolve => { ready = resolve; });
    const worker = { serverId, taskId, serverName: "工作室", repo, branch: "fix/export", base: "main",
      model: "demo/vision", state: "completed", offline: false, projectsCapable: true, setup: { state: "failed", phase: "repo" } };
    const info = { id, source: "worker", worker, name: title, created: now, modified: now, firstMessage: title,
      messageCount: 1, path: "", cwd: `D:/fixture/pi-web/cloud/${serverId}/repos/${repo}` };
    const project = { repo, setup: "npm ci", repoInstall: true, sizes: { environment: 157286400, checkouts: null },
      sessions: { active: 0, finished: 2, total: 3 }, updatedAt: now };
    let busy = true;
    let version = "0.3.0";
    await page.route("**/*", async route => {
      const req = route.request();
      const { origin, pathname } = new URL(req.url());
      if (origin !== base) { errors.push("external request"); return route.abort(); }
      if (!pathname.startsWith("/api/") || pathname.endsWith("/events")) return route.continue();
      const reply = json => route.fulfill({ json });
      if (pathname === "/api/cwd/validate") return reply({ cwd: "D:/project", workspaceKind: "project" });
      if (pathname === "/api/sessions") return reply({ sessions: [info], ...runningFrame() });
      if (pathname === `/api/sessions/${id}`) return reply({ sessionId: id, info, worker, tree: [], leafId: null,
        context: { messages, entryIds: ["1"], hasMore: false, oldestEntryId: null, model: null } });
      if (pathname.endsWith("/state") || pathname === `/api/agent/${id}`) return reply({ running, state: { isStreaming: false } });
      if (pathname === "/api/cloud/servers") return reply({ revision: "1", servers: [{ id: serverId, name: "工作室", sshHost: "fixture", enabled: true }] });
      if (pathname === "/api/cloud/worker") {
        const data = req.postDataJSON();
        requests.push(data);
        assert.equal(data.serverId, serverId);
        switch (data.action) {
          case "probe": return reply({ installed: true, github: false, authorized: true, models: [worker.model], version });
          case "projects": await wait; return reply({ projects: [project] });
          case "projectSet": project.setup = data.setup; return reply({ ok: true });
          case "clearCache": project.sizes.environment = 0; return reply({ ok: true });
          case "deleteProject": return reply({ ok: true });
          case "setupLog": return reply({ log: "npm ERR! missing dependency" });
          case "start": return reply({ ...worker, ...data, output: "", finished: false, branch: data.branch ?? data.base });
          case "finish":
            if (busy) return reply({ id: taskId, blocked: "running" });
            if (data.force) worker.finished = true;
            return reply(data.force ? { id: taskId, finished: true } : { id: taskId, blocked: width === 400 ? "unpushed" : "dirty" });
          default: errors.push(data.action);
        }
      }
      return reply({});
    });
    const named = name => page.getByRole("button", { name, exact: true });
    const shot = async name => {
      await page.mouse.move(1, 1);
      await page.screenshot({ path: join(output, `${theme}-${width}-${name}.png`) });
    };
    const calls = action => requests.filter(r => r.action === action);
    await page.goto(base + "/settings");
    await named("检测 Worker").click();
    await page.getByText(/请部署 Worker/).waitFor();
    assert.equal(calls("projects").length, 0);
    version = "0.4.0";
    await named("检测 Worker").click();
    await page.getByText(/正在加载项目/).waitFor();
    ready();
    const card = page.locator(".worker-project");
    await card.getByText(/统计超时/).waitFor();
    await card.scrollIntoViewIfNeeded();
    await shot("projects");
    const script = card.locator("textarea");
    await script.fill("界".repeat(5500));
    await card.getByText(/16 KiB/).waitFor();
    assert.ok(await named("保存").isDisabled());
    await script.fill("npm run setup");
    await named("保存").click();
    await named("清空缓存").click();
    assert.equal(calls("projectSet")[0].setup, "npm run setup");
    await card.getByText(/工具会保留/).waitFor();
    assert.equal(calls("clearCache").length, 0);
    await named("确认清空").click();
    await card.getByText(/环境 0 B/).waitFor();
    await named("删除项目").click();
    const input = card.locator("input");
    await input.fill("Studio/gallery");
    assert.ok(await named("确认删除").isDisabled());
    assert.equal(calls("deleteProject").length, 0);
    await input.fill(repo);
    await card.scrollIntoViewIfNeeded();
    await shot("delete");
    await named("确认删除").click();
    await card.waitFor({ state: "detached" });
    assert.equal(calls("deleteProject")[0].confirm, repo);

    await page.goto(base);
    const show = page.getByLabel("显示侧边栏");
    if (await show.isVisible()) await show.click();
    const group = page.locator("[data-worker]");
    await group.locator(".sidebar-project-tree-row").hover();
    await named("在 studio/gallery 新建会话").click();
    const form = page.locator(".worker-project-dialog form");
    const fields = form.locator("input");
    assert.equal(await fields.first().inputValue(), repo);
    assert.equal(await fields.nth(1).inputValue(), "main");
    assert.match(await fields.nth(2).inputValue(), /^pi\/\d{4}-\d{2}-\d{2}-[a-f0-9]{4}$/);
    await fields.nth(2).fill("custom");
    await named("取消").click();
    await group.locator(".session-item-title").click();
    await page.getByText("环境准备失败（仓库命令）").waitFor();
    assert.equal(calls("setupLog").length, 0);
    await named("查看日志末尾").click();
    await page.getByText(/missing dependency/).waitFor();
    await shot("setup");
    await named("收起日志").click();
    await named("结束工作").click();
    await page.getByText("任务正在运行，请先停止").waitFor();
    assert.equal(await named("放弃这些改动并结束").count(), 0);
    assert.equal("force" in calls("finish")[0], false);
    busy = false;
    await named("结束工作").click();
    await page.getByText(width === 400 ? "这些改动还没有推送到 GitHub" : "上次推送之后还有新改动").waitFor();
    assert.deepEqual(calls("finish")[1], { serverId, action: "finish", id: taskId });
    await shot("finish");
    await named("放弃这些改动并结束").click();
    await page.locator(".worker-editor textarea[readonly]").waitFor();
    assert.equal(calls("finish")[2].force, true);
    assert.equal(await page.locator(".worker-editor button").count(), 0);
    await named("在此分支新建会话").click();
    assert.equal(await fields.nth(1).inputValue(), worker.branch);
    assert.equal(await fields.nth(2).inputValue(), "");
    await named("取消").click();
    if (await show.isVisible()) await show.click();
    await group.locator(".is-finished .session-item-more").click();
    await page.locator(".worker-resume-item").waitFor();
    assert.equal(await page.locator(".session-item-menu [role=menuitem]").count(), 1);
    await page.locator(".worker-resume-item").click();
    await form.getByText("选择模型").click();
    await page.locator(".app-menu").getByText("demo/vision").click();
    await form.locator("textarea").fill("验证续开");
    await form.getByText("启动任务").click();
    await form.waitFor({ state: "detached" });
    const [start] = calls("start");
    assert.equal(start.base, worker.branch);
    assert.equal(start.repo, repo);
    assert.equal("branch" in start, false);
    assert.deepEqual(errors, []);
    console.log("PASS", theme, width);
    await page.close();
  }
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
}
