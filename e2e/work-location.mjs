import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";

const output = "test-results/work-location";
await mkdir(output, { recursive: true });
const bundle = await build({ entryPoints: ["e2e/work-location.fixture.tsx"], bundle: true, platform: "browser",
  format: "iife", write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' }, loader: { ".woff2": "dataurl", ".ttf": "dataurl" }, logLevel: "warning" });
const rawCss = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"].map((file) => readFile(file, "utf8")))).join("\n");
const { css } = await postcss([tailwind({ optimize: false })]).process(rawCss.replace(/^@import "@xterm.*;$/m, ""), { from: "app/globals.css" });
const html = '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>';
const server = createServer((req, res) => {
  if (req.url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(css); }
  else if (req.url === "/fixture.js") { res.setHeader("Content-Type", "application/javascript"); res.end(bundle.outputFiles[0].contents); }
  else { res.setHeader("Content-Type", "text/html"); res.end(html); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined) });
const root = "D:/fixture/acme-web";
const branchFixture = { projectRoot: root, projectKey: root, isGit: true, isTopLevel: true, branches: ["main", "fixture-branch"], remoteBranches: [], worktrees: [{ path: root, branch: "main", isMain: true }] };
const primary = { id: "10000000-0000-4000-8000-000000000001", name: "工作室 ARM 开发服务器", sshHost: "honor-dev", enabled: true };
const secondary = { id: "fixture-b", name: "实验室服务器", sshHost: "fixture-alias-b", enabled: true };
const hidden = { id: "fixture-disabled", name: "已停用的机器", sshHost: "fixture-alias-disabled", enabled: false };

try {
  for (const theme of ["light", "dark"]) for (const width of [1280, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 720 }, colorScheme: theme, hasTouch: width === 320, isMobile: width === 320, reducedMotion: "reduce" });
    const cloud = [], local = [], created = [], submissions = [], errors = [];
    let worktrees = branchFixture.worktrees;
    const switched = [];
    let servers = [primary, secondary, hidden], revision = "initial";
    let holdStatus, holdSubmit, allHealthy = false;
    const remoteSession = { sessionId: "remote-fixture-session", cwd: "D:/fixture/cloud-workspaces/0123456789abcdef", task: "0123456789abcdef" };
    const taskActions = [];
    let paused = false;
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript((theme) => {
      localStorage.setItem("pi-locale", "zh-CN");
      localStorage.setItem("pi-theme", theme);
      const fetch = window.fetch;
      window.cloudCacheModes = [];
      window.lastStatusSignal = null;
      window.fetch = (url, init) => {
        if (String(url).startsWith("/api/cloud/")) window.cloudCacheModes.push(init?.cache);
        if (String(url).startsWith("/api/cloud/status?")) window.lastStatusSignal = init?.signal;
        return fetch(url, init);
      };
    }, theme);
    await page.route("**/*", async (route) => {
      const req = route.request();
      if (!req.url().startsWith(base)) return route.abort();
      const { pathname, searchParams } = new URL(req.url());
      if (!pathname.startsWith("/api/")) return route.continue();
      if (pathname.startsWith("/api/cloud/")) {
        const id = searchParams.get("server");
        cloud.push({ path: pathname, method: req.method(), marker: req.headers()["x-pi-cloud"], id });
        if (pathname.endsWith("/servers")) return route.fulfill({ json: { servers, revision } });
        if (pathname === `/api/cloud/sessions/${remoteSession.sessionId}`) {
          const action = req.method() === "POST" ? req.postDataJSON().action : null;
          if (action) taskActions.push(action);
          if (action === "pause") paused = true;
          if (action === "resume") paused = false;
          return route.fulfill({ json: { task: remoteSession.task, repo: "example-org/very-long-project-name", base: "feature/one", paused, patch: action === "export" ? "D:/fixture/change.patch" : undefined } });
        }
        if (pathname.endsWith("/sessions")) {
          submissions.push(req.postDataJSON());
          if (submissions.length === 1) return route.abort("failed");
          if (submissions.length === 2) return route.fulfill({ status: 503, json: { error: "Fixture: model unavailable", task: remoteSession.task, cwd: remoteSession.cwd } });
          await holdSubmit;
          return route.fulfill({ json: remoteSession });
        }
        if (pathname.endsWith("/status")) {
          if (holdStatus) {
            await holdStatus;
            // A ready response from a now-disabled server must not reopen/enable the old menu.
            return route.fulfill({ json: { online: true, worker: true, vpn: true, debian: true, docker: true } }).catch(() => {});
          }
          if (allHealthy) return route.fulfill({ json: { online: true, worker: true, vpn: true, debian: true, docker: true } });
          if (id === secondary.id) return route.fulfill({ json: { online: true, worker: true, vpn: false, debian: true, docker: true } });
          if (width === 320 && theme === "light") return route.fulfill({ status: 503, json: { error: "no snapshot" } });
          return route.fulfill({ json: { online: width === 1280, worker: theme === "light", vpn: true, debian: true, docker: false } });
        }
        if (pathname.endsWith("/repos")) return route.fulfill({ json: { repos: ["example-org/very-long-project-name", "octocat/second"] } });
        if (pathname.endsWith("/branches")) return route.fulfill({ json: searchParams.get("repo") === "example-org/very-long-project-name"
          ? { branches: ["main", "feature/one"], defaultBranch: "main" }
          : searchParams.get("repo") === "octocat/second" ? { branches: ["trunk", "release"], defaultBranch: "trunk" } : {} });
      }
      if (pathname === "/api/worktrees/fetch") return route.fulfill({ json: { branches: branchFixture.branches, remoteBranches: ["origin/example"] } });
      if (pathname === "/api/worktrees") {
        if (req.method() === "PUT") {
          const { cwd, branch } = req.postDataJSON();
          switched.push(branch);
          worktrees = worktrees.map((tree) => tree.path === cwd ? { ...tree, branch } : tree);
          return route.fulfill({ json: { branch } });
        }
        if (req.method() === "POST") {
          const submission = req.postDataJSON();
          created.push(submission);
          const newTree = { path: "D:/fixture/acme-web-worktrees/" + submission.branch, branch: submission.branch, isMain: false };
          worktrees = [...worktrees, newTree];
          return route.fulfill({ json: newTree });
        }
        return route.fulfill({ json: { ...branchFixture, worktrees, currentWorktreePath: searchParams.get("cwd") } });
      }
      if (pathname === "/api/models") return route.fulfill({ json: { models: {}, modelList: [{ id: "fixture", name: "Pi Model", provider: "fixture" }, { id: "alternate", name: "Alternate Model", provider: "fixture" }], defaultModel: { provider: "fixture", modelId: "fixture" } } });
      if (pathname === '/api/sessions') return route.fulfill({ json: { sessions: [{ id: 'fixture-session', cwd: root, path: 'D:/fixture/session.jsonl', created: '2026-01-01T00:00:00.000Z', modified: '2026-01-01T00:00:00.000Z', firstMessage: '工作位置交互预览', messageCount: 1 }] } });
      if (pathname === '/api/sessions/search') return route.fulfill({ json: { results: [] } });
      if (pathname === "/api/sessions/fixture-session") return route.fulfill({ json: { context: { messages: [], entryIds: [] }, tree: [], leafId: null } });
      if (pathname === `/api/sessions/${remoteSession.sessionId}`) return route.fulfill({ json: { sessionId: remoteSession.sessionId, context: {
        messages: [{ role: "user", content: submissions.at(-1).message, timestamp: 0 }], entryIds: ["remote-entry"],
      }, tree: [], leafId: "remote-entry" } });
      if (/^\/api\/agent\/[^/]+\/lease$/.test(pathname)) return route.fulfill({ status: 403, json: {} });
      if (req.method() === "POST" && pathname.startsWith("/api/agent/")) {
        local.push(pathname);
        return route.fulfill({ status: 403, json: { error: "fixture: execution prevented" } });
      }
      if (/\/events$/.test(pathname)) return route.fulfill({ contentType: "text/event-stream", body: "event: close\ndata: {}\n\n" });
      return route.fulfill({ json: { sessions: [], ids: [] } });
    });
    await page.goto(base);
    await page.evaluate((theme) => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
    const input = page.locator(".chat-input-textarea");
    const remoteInput = page.getByRole("textbox", { name: "描述远程任务…" });
    const bar = page.locator(".composer-location-bar");
    page.setDefaultTimeout(5000);
    const localTrigger = page.getByRole("button", { name: "工作位置: acme-web" });
    const remoteTrigger = page.getByRole("button", { name: `工作位置: ${primary.name}` });
    const secondTrigger = page.getByRole("button", { name: `工作位置: ${secondary.name}` });
    const locationMenu = page.getByRole("menu", { name: "工作位置", exact: true });
    const send = page.getByRole("button", { name: "发送", exact: true });
    const suffix = `${theme}-${width}.png`;
    await bar.waitFor();
    assert.equal(await bar.getByRole("button").count(), 1);
    const remoteTab = locationMenu.getByRole("menuitemradio", { name: "远程", exact: true });
    const localTab = locationMenu.getByRole("menuitemradio", { name: "本地", exact: true });
    const branchAction = locationMenu.getByRole("menuitem", { name: /分支/ });
    const worktreeAction = locationMenu.getByRole("menuitem", { name: /^工作树/ });
    const inspectPane = async (name) => {
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.locator('.native-popover:visible').count(), 1, name);
      const rect = await locationMenu.boundingBox();
      assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= width + 1 && rect.y + rect.height <= (await bar.boundingBox()).y + 1, `${name} stays above the composer`);
      assert.ok(await locationMenu.locator('.workspace-pane').evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll('[role=menu],[role=listbox]')].every((child) => {
        const box = child.getBoundingClientRect(), pane = el.getBoundingClientRect();
        return box.left >= pane.left - 1 && box.right <= pane.right + 1 && box.top >= pane.top - 1;
      })), `${name} fits in the right pane`);
      await locationMenu.screenshot({ path: `${output}/panel-${name}-${suffix}` });
    };
    assert.ok((await bar.boundingBox()).y < (await input.boundingBox()).y);
    assert.equal(await page.locator(".chat-composer-controls .chat-project-context").count(), 0);
    assert.deepEqual(cloud, []);
    await page.screenshot({ path: `${output}/local-${suffix}` });
    const sidebar = page.locator('aside.app-sidebar');
    await sidebar.evaluate((el, w) => {
      el.hidden = false;
      el.style.cssText = `position:fixed;inset:0 auto 0 0;width:${w}px;z-index:100`;
      if (window.innerWidth > 640) el.nextElementSibling.style.marginLeft = `${w}px`;
    }, width === 1280 ? 260 : 240);
    const search = sidebar.getByRole('searchbox');
    await sidebar.locator('.session-item-title').first().waitFor();
    await page.screenshot({ path: `${output}/sidebar-${suffix}` });
    assert.equal(await search.getAttribute('placeholder'), '搜索');
    const layout = await page.evaluate(() => {
      const rect = (s) => document.querySelector(s).getBoundingClientRect();
      const cx = (s) => rect(s).x + rect(s).width / 2;
      const cy = (s) => rect(s).y + rect(s).height / 2;
      return {
        chrome: ['.sidebar-search-input', '.sidebar-search-icon', '.sidebar-chrome-button', '.sidebar-chrome-button:last-child'].map(cy),
        sidebarRight: ['.sidebar-chrome-button:last-child', '.sidebar-project-tree-tools button:last-child', '.sidebar-project-tree-row-actions button:last-child'].map(cx),
        icons: ['.sidebar-search-icon', '.sidebar-new-plus', '.sidebar-tasks-row svg', '.sidebar-artifacts-row svg', '.sidebar-project-tree-folder'].map(cx),
        labels: ['.sidebar-scheduled-label', '.sidebar-project-tree-name', '.session-item-title'].map(s => rect(s).x),
        composerIcons: ['.composer-location-bar svg', '.composer-attach-button svg', '.model-selector svg'].map(cx),
        composerLabels: ['.composer-location-chip span', '.model-selector button span'].map(s => rect(s).x),
        locationRow: ['.composer-location-chip svg', '.composer-location-chip span'].map(cy),
        modelRow: ['.model-selector button svg', '.model-selector button span'].map(cy),
        editorRow: ['.composer-attach-button svg', '.chat-input-textarea', '.composer-send-button svg'].map(cy),
        rightEdge: [cx('.composer-send-button'), Math.max(...[...document.querySelectorAll('.chat-composer-controls button svg')].map(el => el.getBoundingClientRect()).filter(r => r.width).map(r => r.x + r.width / 2))],
      };
    });
    console.log(suffix, layout);
    for (const [key, values] of Object.entries(layout)) assert.ok(Math.max(...values) - Math.min(...values) <= 1, key);
    for (const heading of await sidebar.locator('.sidebar-chats-title').all()) {
      await heading.click();
      assert.doesNotMatch(await heading.innerText(), /\(\d+\)/);
      await heading.click();
    }
    await search.fill('交互');
    const fullSearch = page.waitForRequest(req => req.url().includes('/api/sessions/search?'));
    await search.press('Enter');
    await fullSearch;
    await search.press('Escape');
    assert.equal(await search.inputValue(), '交互');
    await sidebar.locator('.sidebar-search-clear').click();
    assert.equal(await search.inputValue(), '');
    await sidebar.evaluate(el => { el.hidden = true; el.nextElementSibling.style.marginLeft = ''; });

    await localTrigger.press("ArrowDown");
    await locationMenu.waitFor();
    assert.equal(await localTab.getAttribute("aria-checked"), "true");
    await branchAction.filter({ hasText: "main" }).waitFor();
    await locationMenu.getByRole("menuitemradio", { name: "other" }).waitFor();
    assert.deepEqual(cloud, []);
    await inspectPane('local');
    await remoteTab.click();
    await locationMenu.getByRole("menuitem", { name: primary.name }).waitFor();
    assert.equal(await locationMenu.getByRole("menuitem").count(), 3);
    await locationMenu.getByRole("menuitem", { name: secondary.name }).waitFor();
    await locationMenu.getByRole("menuitem", { name: "管理服务器…" }).waitFor();
    assert.equal(await locationMenu.getByRole("menuitem", { name: hidden.name }).count(), 0);
    assert.equal(await locationMenu.getByRole("separator").count(), 1);
    const menuBox = await locationMenu.boundingBox();
    const triggerBox = await localTrigger.boundingBox();
    assert.ok(menuBox.x >= 0 && menuBox.y >= 0 && menuBox.x + menuBox.width <= width + 1);
    assert.ok(menuBox.y + menuBox.height <= triggerBox.y, "menu opens above its trigger");
    await inspectPane('servers');
    await locationMenu.getByRole("menuitem", { name: primary.name }).click();
    const github = locationMenu.getByRole("menuitem", { name: /从 GitHub 开发/ });
    const folder = locationMenu.getByRole("menuitem", { name: /打开远程文件夹/ });
    await github.waitFor();
    assert.equal(await github.locator("small").textContent(), "为任务创建独立的仓库副本");
    assert.equal(await folder.locator("small").textContent(), "直接编辑已有目录（暂不可用）");
    assert.ok(await locationMenu.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    assert.equal(await folder.isDisabled(), true);
    await folder.evaluate((button) => button.click());
    assert.equal(await input.count(), 1, "folder placeholder cannot switch to an executable session");
    await inspectPane('actions');
    await page.keyboard.press("ArrowLeft");
    await locationMenu.getByRole("menuitem", { name: primary.name }).waitFor();
    await locationMenu.getByRole('menuitem', { name: primary.name }).click();
    await github.click();
    await locationMenu.getByRole('menuitemradio', { name: 'octocat/second' }).waitFor();
    await locationMenu.locator('.workspace-heading').click();
    await github.waitFor();
    await locationMenu.locator('.workspace-heading').click();
    await locationMenu.getByRole('menuitem', { name: primary.name }).waitFor();
    assert.equal(cloud.at(-1).path, '/api/cloud/repos');
    await page.keyboard.press("Escape");
    assert.equal(await localTrigger.evaluate((el) => el === document.activeElement), true);
    await localTrigger.click();
    await remoteTab.click();
    await locationMenu.getByRole("menuitem", { name: "管理服务器…" }).click();
    await page.waitForFunction(() => document.querySelector("#fixture-settings").textContent === "servers");

    const chooseGithub = async (trigger, server) => {
      await trigger.click();
      await remoteTab.click();
      await locationMenu.getByRole("menuitem", { name: server.name }).click();
      await github.click();
      await locationMenu.getByRole("menuitemradio", { name: "example-org/very-long-project-name" }).waitFor();
      await inspectPane('repos');
      await locationMenu.getByRole("menuitemradio", { name: "example-org/very-long-project-name" }).click();
      await locationMenu.getByRole("menuitemradio", { name: /main/ }).waitFor();
      await inspectPane('remote-branches');
      await locationMenu.getByRole("menuitemradio", { name: "feature/one" }).click();
    };
    const draft = "!do-not-run-this-local-draft";
    await input.fill(draft);
    await localTrigger.click();
    await remoteTab.click();
    await locationMenu.getByRole("menuitem", { name: primary.name }).click();
    await page.keyboard.press("Escape");
    assert.equal(await input.inputValue(), draft);
    await chooseGithub(localTrigger, primary);
    await remoteTrigger.waitFor();
    assert.deepEqual(cloud.map(({ path }) => path), ["/api/cloud/servers", "/api/cloud/repos", "/api/cloud/repos", "/api/cloud/branches"], "device menus/preview do not probe SSH");
    assert.equal(await bar.getByRole("button").count(), 1);
    assert.match(await remoteTrigger.innerText(), /feature\/one/);
    assert.equal(await input.count(), 0, "local editor is not mounted");
    assert.equal(await remoteInput.inputValue(), "", "local draft is not copied to the remote editor");
    await page.getByText(/同一 UID.*不是安全沙箱/).waitFor();
    const remoteModel = page.locator(".composer-remote-preview .model-selector > button");
    await remoteModel.filter({ hasText: "Pi Model" }).click({ timeout: 3000 });
    await page.getByRole("option", { name: /Alternate Model/ }).click();
    assert.match(await remoteModel.innerText(), /Alternate Model/);
    assert.equal(await send.isDisabled(), true);
    await remoteInput.fill("A remote-only draft");
    await remoteInput.press("Enter");
    await remoteInput.press("Control+Enter");
    await send.evaluate((button) => button.click());
    assert.deepEqual(submissions, [], "no dispatch without explicitly selecting Debian");
    assert.deepEqual(local, [], "no local dispatch from the remote editor");

    await page.screenshot({ path: `${output}/remote-${suffix}` });
    await remoteTrigger.click();
    await locationMenu.getByRole("menuitemradio", { name: "feature/one", checked: true }).waitFor();
    await locationMenu.locator(".workspace-heading").click();
    await locationMenu.getByRole("menuitemradio", { name: "octocat/second" }).click();
    await locationMenu.getByRole("menuitemradio", { name: /trunk/ }).click();
    assert.match(await remoteTrigger.innerText(), /octocat\/second.*trunk/);
    assert.match(await remoteModel.innerText(), /Alternate Model/);

    assert.deepEqual(cloud.map(({ path }) => path), ["/api/cloud/servers", "/api/cloud/repos", "/api/cloud/repos", "/api/cloud/branches", "/api/cloud/branches", "/api/cloud/repos", "/api/cloud/branches"]);
    const runtimeTrigger = page.getByRole("button", { name: /^环境:/ });
    await runtimeTrigger.click();
    const environments = page.getByRole("menu", { name: "环境" });
    const canRun = width === 1280 && theme === "light";
    await environments.getByText(canRun ? "任务服务在线 · VPN 已验证" : width === 1280 ? "SSH 已连通，但任务服务不可用。"
      : theme === "light" ? "暂未取得服务器状态。" : "无法通过 SSH 连接服务器。").waitFor();
    const debian = environments.getByRole("menuitemradio", { name: /^Debian/ });
    assert.equal(await debian.isDisabled(), !canRun);
    assert.equal(await environments.getByRole("menuitemradio", { name: /^Docker/ }).isDisabled(), true);
    await page.screenshot({ path: `${output}/environments-${suffix}` });
    if (canRun) {
      await debian.click();
      await page.getByRole("button", { name: "环境: Debian" }).waitFor();
    } else await page.keyboard.press("Escape");
    assert.equal(cloud.at(-1).id, primary.id);

    await chooseGithub(remoteTrigger, secondary);
    await secondTrigger.waitFor();
    assert.equal(await input.count(), 0);
    assert.equal(await send.isDisabled(), true);
    assert.match(await secondTrigger.innerText(), /feature\/one/);
    await page.getByRole("button", { name: "环境: 环境" }).waitFor();
    assert.deepEqual(cloud.filter(({ path }) => path === "/api/cloud/status").map(({ id }) => id), [primary.id]);
    await runtimeTrigger.click();
    await environments.getByText("服务器 VPN 未通过验证。").waitFor();
    assert.equal(await debian.isDisabled(), true);
    await page.keyboard.press("Escape");
    assert.equal(cloud.at(-1).id, secondary.id);
    allHealthy = true;
    await runtimeTrigger.click();
    await environments.getByText("任务服务在线 · VPN 已验证").waitFor();
    assert.equal(await debian.isDisabled(), true, "a healthy non-honor-dev server must not offer Debian");
    assert.equal(await environments.getByRole("menuitemradio", { name: /^Docker/ }).isDisabled(), true, "Docker stays disabled even when healthy");
    await page.keyboard.press("Escape");
    allHealthy = false;

    let releaseStatus;
    holdStatus = new Promise((resolve) => { releaseStatus = resolve; });
    try {
      const openPendingStatus = async () => {
        const request = page.waitForRequest((req) => new URL(req.url()).searchParams.get("server") === secondary.id);
        await runtimeTrigger.click();
        await request;
        await environments.getByText("正在检查服务器…").waitFor();
        assert.equal(await debian.isDisabled(), true);
      };
      await openPendingStatus();
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => window.lastStatusSignal?.aborted);
      await openPendingStatus();
      revision = "disabled";
      servers = [primary, { ...secondary, enabled: false }, hidden];
      const refresh = page.waitForResponse((response) => response.url().endsWith("/api/cloud/servers"));
      await page.evaluate(() => window.dispatchEvent(new Event("pi:cloud-servers-changed")));
      await refresh;
      await page.getByText("当前服务器不可用。请重新选择工作位置。").waitFor();
      assert.equal(await environments.count(), 0);
      await page.waitForFunction(() => window.lastStatusSignal?.aborted);
    } finally {
      releaseStatus();
      holdStatus = undefined;
    }
    assert.equal(await runtimeTrigger.isDisabled(), true);
    assert.equal(await send.isDisabled(), true);
    assert.equal(await input.count(), 0, "disabling a selected server never mounts the local composer");
    assert.ok(cloud.every(({ method, marker }) => method === "GET" && marker === "status"));
    assert.deepEqual(await page.evaluate(() => window.cloudCacheModes), cloud.map(() => "no-store"));
    assert.deepEqual(local, []);

    await secondTrigger.click();
    assert.equal(await locationMenu.getByRole("menuitem", { name: secondary.name }).count(), 0);
    await localTab.click();
    await locationMenu.getByRole("menuitemradio", { name: "acme-web" }).click();
    await input.waitFor();
    assert.equal(await input.inputValue(), draft);
    assert.equal(await send.isEnabled(), true);
    {
      await localTrigger.click();
      await branchAction.click();
      const branchPanel = page.getByRole("menu", { name: "切换分支" });
      await branchPanel.getByRole("menuitem", { name: "fixture-branch" }).waitFor();
      await page.screenshot({ path: `${output}/local-branches-${suffix}` });
      assert.ok(await branchPanel.evaluate((el) => Boolean(el.closest('.workspace-picker .workspace-pane'))), "branches must open in the right pane");
      await inspectPane('branches');
      await branchPanel.getByRole('menuitem', { name: /从远端拉取/ }).click();
      await branchPanel.getByText('origin/example').waitFor();
      await inspectPane('fetch');
      await branchPanel.locator('.sidebar-project-context-menu-back').click();
      await worktreeAction.click();
      await page.getByRole('menu', { name: '切换工作树' }).locator('.sidebar-project-context-menu-back').press('ArrowLeft');
      await branchAction.click();
      await remoteTab.click();
      assert.equal(await branchPanel.count(), 0);
      await localTab.click();
      for (const name of ['fixture-branch', 'main']) {
        await branchAction.click();
        await branchPanel.getByRole('menuitem', { name, exact: true }).click();
        await locationMenu.waitFor({ state: 'hidden' });
        await localTrigger.click();
        await branchAction.filter({ hasText: name }).waitFor();
      }
      assert.deepEqual(switched, ['fixture-branch', 'main']);
      await worktreeAction.click();
      const addTree = page.getByRole('menu', { name: '切换工作树' }).getByRole("menuitem", { name: /新建工作树/ });
      await addTree.waitFor();
      await inspectPane('worktrees');
      await addTree.click();
      const combo = page.getByRole("combobox", { name: /分支/ });
      await combo.waitFor();
      await remoteTab.click();
      await locationMenu.getByRole('menuitem', { name: primary.name }).waitFor();
      await localTab.click();
      await worktreeAction.click();
      await addTree.click();
      await inspectPane('new-tree');
      await combo.press('ArrowDown');
      await combo.press('Escape');
      await combo.press('Escape');
      await addTree.click();
      await page.getByRole('menu', { name: '新建工作树' }).locator('.sidebar-project-context-menu-back').click();
      await addTree.click();
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await addTree.click();
      await combo.fill("fixture");
      await inspectPane('filtered');
      await page.getByRole("option", { name: "fixture-branch" }).click();
      await page.getByRole("button", { name: "创建", exact: true }).click();
      await bar.getByRole("button", { name: /fixture-branch/ }).click();
      await branchAction.filter({ hasText: "fixture-branch" }).waitFor();
      assert.deepEqual(created, [{ cwd: root, branch: "fixture-branch" }]);
      await worktreeAction.click();
      await page.getByRole("menu", { name: "切换工作树" }).getByRole("menuitem", { name: /^main/ }).click();
      await localTrigger.click();
      await branchAction.filter({ hasText: "main" }).waitFor();
      await branchAction.click();
      await input.click();
      assert.equal(await locationMenu.count(), 0);
      assert.equal(await branchPanel.count(), 0);
      await localTrigger.click();
      await locationMenu.getByRole('menuitemradio', { name: 'other' }).click();
      await bar.getByRole('button', { name: '工作位置: other' }).click();
      await locationMenu.getByRole('menuitemradio', { name: 'acme-web' }).click();
    }
    allHealthy = true;
    await input.fill(draft);
    await chooseGithub(localTrigger, primary);
    await remoteTrigger.waitFor();
    assert.equal(await remoteInput.inputValue(), "");
    await remoteInput.fill("Implement the fixture feature");
    await remoteModel.filter({ hasText: "Pi Model" }).click();
    await page.getByRole("option", { name: /Alternate Model/ }).click();
    await runtimeTrigger.click();
    await debian.click();
    await send.waitFor();
    assert.equal(await remoteTrigger.locator("span").evaluate((el) => getComputedStyle(el).whiteSpace), "normal", "the repository and branch must not be ellipsized before sending");
    await page.screenshot({ path: `${output}/ready-${suffix}` });

    await remoteInput.evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true, ctrlKey: true })));
    assert.deepEqual(submissions, [], "IME confirmation must not send");
    await send.click();
    await page.getByRole("alert").filter({ hasText: "无法确认远程消息" }).waitFor();
    const retry = page.getByRole("button", { name: "重试发送", exact: true });
    assert.equal(await remoteInput.inputValue(), "Implement the fixture feature");
    await retry.click();
    await page.getByRole("alert").filter({ hasText: /Fixture: model unavailable/ }).getByText(/任务 ID：0123456789abcdef/).waitFor();
    assert.equal(await remoteInput.inputValue(), "Implement the fixture feature");
    await page.screenshot({ path: `${output}/retry-${suffix}` });

    let releaseSubmit;
    holdSubmit = new Promise((resolve) => { releaseSubmit = resolve; });
    const openSession = page.waitForRequest((req) => new URL(req.url()).pathname === `/api/sessions/${remoteSession.sessionId}`);
    try {
      await retry.evaluate((button) => { button.click(); button.click(); });
      await page.getByText("正在启动远程会话…").waitFor();
      assert.equal(await retry.isDisabled(), true);
      assert.equal(await remoteTrigger.isDisabled(), true);
      assert.equal(await remoteInput.getAttribute("readonly"), "");
    } finally { releaseSubmit(); }
    await openSession;
    await page.waitForFunction((id) => document.querySelector("#fixture-session").textContent === id, remoteSession.sessionId);
    assert.equal(await page.getByText("Implement the fixture feature", { exact: true }).count(), 1);
    assert.match(submissions[0].requestId, /^[\da-f-]{36}$/i);
    const expected = { serverId: primary.id, repo: "example-org/very-long-project-name", base: "feature/one", runtime: "debian", provider: "fixture", modelId: "alternate", message: "Implement the fixture feature", requestId: submissions[0].requestId };
    assert.deepEqual(submissions, [expected, expected, expected], "retries keep the request ID; double click sends at most once");
    assert.deepEqual(cloud.filter(({ path }) => path === "/api/cloud/sessions").map(({ method, marker }) => [method, marker]), Array(3).fill(["POST", "status"]));
    assert.deepEqual(local, [], "opening the resulting session must not send the message again locally");
    const pause = page.getByRole("button", { name: "暂停任务", exact: true });
    await pause.click();
    const resume = page.getByRole("button", { name: "恢复任务", exact: true });
    await resume.waitFor();
    assert.equal(await page.locator("[inert] .chat-composer").count(), 1);
    await resume.click();
    await pause.waitFor();
    await page.getByRole("button", { name: "导出补丁", exact: true }).click();
    await page.getByText("D:/fixture/change.patch", { exact: true }).waitFor();
    assert.deepEqual(taskActions, ["pause", "resume", "export"]);
    await page.locator("#fixture-new").evaluate((button) => button.click());
    await input.waitFor();
    assert.equal(await input.inputValue(), draft, "opening the remote session must not consume the local draft");
    await chooseGithub(localTrigger, primary);
    await remoteTrigger.waitFor();
    await runtimeTrigger.click();
    await debian.click();
    await remoteInput.fill("A separate remote submission");
    holdSubmit = new Promise((resolve) => { releaseSubmit = resolve; });
    try {
      await send.click();
      await page.getByText("正在启动远程会话…").waitFor();
      await page.locator("#fixture-existing").evaluate((button) => button.click());
      await input.waitFor();
      await input.fill("A normal existing-session draft");
      const staleResponse = page.waitForResponse((response) => response.url().endsWith("/api/cloud/sessions"));
      releaseSubmit();
      await (await staleResponse).finished();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.locator("#fixture-session").textContent(), "fixture-session", "a late cloud result must not hijack existing-session navigation");
      assert.equal(await input.inputValue(), "A normal existing-session draft");
      assert.notEqual(submissions[3].requestId, expected.requestId, "a new composer gets a new request id");
    } finally { releaseSubmit(); }
    assert.equal(await bar.count(), 0);
    assert.equal(await send.isEnabled(), true, "leaving preview for an existing session must not leave it blocked");
    await page.locator("#fixture-chat").evaluate((button) => button.click());
    await input.waitFor();
    assert.equal(await bar.count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`PASS: location menus, local worktrees, stale status, Debian-only remote send, idempotent retries, no double send, session navigation and local draft isolation (4 view/theme pairs). Screenshots: ${output}`);
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
