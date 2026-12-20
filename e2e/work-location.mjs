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
const repo = "example-org/very-long-project-name";
const secondRepo = "octocat/second";
const retiredBranch = "feature/retired";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Zk1sAAAAASUVORK5CYII=";
const branchFixture = { projectRoot: root, projectKey: root, isGit: true, isTopLevel: true, branches: ["main", "fixture-branch"], remoteBranches: [], worktrees: [{ path: root, branch: "main", isMain: true }] };
const primary = { id: "10000000-0000-4000-8000-000000000001", name: "工作室 ARM 开发设备", sshHost: "fixture-usb-a", enabled: true, transport: "usb" };
const secondary = { id: "10000000-0000-4000-8000-000000000002", name: "实验室服务器", sshHost: "fixture-alias-b", enabled: true };
const hidden = { id: "fixture-disabled", name: "已停用的机器", sshHost: "fixture-alias-disabled", enabled: false, transport: "ssh" };
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';

try {
  for (const theme of ["light", "dark"]) for (const width of [1280, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 720 }, colorScheme: theme, hasTouch: width === 320, isMobile: width === 320, reducedMotion: "reduce" });
    const cloud = [], local = [], created = [], submissions = [], probes = [], legacyStarts = [], cloudPrompts = [], errors = [];
    const workerModels = ["fixture-worker/first", "fixture-worker/vision"];
    const firstWorkerPrompt = 'Implement the Worker fixture feature\n\n  Keep @scope/pkg unchanged.';
    const firstSwarmPrompt = '  /swarm Implement the fixture feature\n\n  Keep @scope/pkg unchanged.  ';
    const followupSwarmPrompt = '  /swarm Review @scope/pkg and #"literal"\n  Preserve indentation.  ';
    let worktrees = branchFixture.worktrees;
    const switched = [];
    let servers = [primary, hidden], revision = "initial", workerVersion = "0.5.0";
    let holdProbe, holdSubmit, holdSearch, holdServers;
    const remoteSession = { sessionId: "remote-fixture-session", cwd: "D:/fixture/cloud-workspaces/0123456789abcdef", task: "0123456789abcdef" };
    const workerHistory = new Map();
    const cloudChild = { id: "remote-fixture-member", cwd: remoteSession.cwd, path: "/fixture/member.jsonl",
      name: "API member", firstMessage: "Review API", created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", messageCount: 1,
      relation: { kind: "subagent", parentSessionId: remoteSession.sessionId, status: "running", profile: "api" } };
    const legacyInfo = { ...cloudChild, id: remoteSession.sessionId, relation: undefined, name: 'Cloud swarm' };
    const taskActions = [];
    let paused = false;
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript((theme) => {
      localStorage.setItem("pi-locale", "zh-CN");
      localStorage.setItem("pi-theme", theme);
      const fetch = window.fetch;
      window.cloudCacheModes = [];
      window.lastProbeSignal = null;
      window.fetch = (url, init) => {
        if (String(url).startsWith("/api/cloud/")) window.cloudCacheModes.push(init?.cache);
        if (url === "/api/cloud/worker" && JSON.parse(init?.body ?? "{}").action === "probe") window.lastProbeSignal = init?.signal;
        return fetch(url, init);
      };
    }, theme);
    await page.route("**/*", async (route) => {
      const req = route.request();
      const { origin, pathname, searchParams } = new URL(req.url());
      if (origin !== base) return route.abort();
      if (!pathname.startsWith("/api/")) return route.continue();
      if (pathname.startsWith("/api/cloud/")) {
        const id = searchParams.get("server");
        const query = searchParams.get("q"), page = searchParams.get("page"), repository = searchParams.get("repo");
        cloud.push({ path: pathname, method: req.method(), marker: req.headers()["x-pi-cloud"], id, query, page, repository });
        if (pathname.endsWith("/servers")) { await holdServers; return route.fulfill({ json: { servers, revision } }); }
        if (pathname === `/api/cloud/swarm/${remoteSession.sessionId}`) return route.fulfill({ json: {
          members: [{ name: 'api', task: 'Review API', status: 'running', sessionId: cloudChild.id }],
          posts: [{ from: 'api', text: 'board check' }],
        } });
        if (pathname === `/api/cloud/sessions/${remoteSession.sessionId}`) {
          const action = req.method() === "POST" ? req.postDataJSON().action : null;
          if (action) taskActions.push(action);
          if (action === "pause") paused = true;
          if (action === "resume") paused = false;
          return route.fulfill({ json: { task: remoteSession.task, repo: "example-org/very-long-project-name", base: "feature/one", paused, patch: action === "export" ? "D:/fixture/change.patch" : undefined } });
        }
        if (pathname === "/api/cloud/sessions" && req.method() === "POST") {
          legacyStarts.push(req.postDataJSON());
          return route.fulfill({ status: 410, json: { error: "Obsolete Debian creation endpoint" } });
        }
        if (pathname === "/api/cloud/worker") {
          const body = req.postDataJSON();
          assert.equal(req.method(), "POST");
          assert.equal(req.headers()["x-pi-cloud"], "status");
          if (body.action === "probe") {
            probes.push(body.serverId);
            if (body.serverId === secondary.id) await holdProbe;
            return route.fulfill({ json: { installed: true, version: workerVersion, github: true, authorized: true, models: workerModels } }).catch(() => {});
          }
          if (body.action === "start") {
            submissions.push(body);
            if (submissions.length === 1) return route.abort("failed");
            if (submissions.length === 2) return route.fulfill({ status: 409, json: { error: "Fixture: model unavailable" } });
            await holdSubmit;
            const task = { id: body.id, repo: body.repo, base: body.workspaceKind ? "workspace" : body.base || "main",
              branch: body.workspaceKind ? "workspace" : "", model: body.model, state: "completed", output: "" };
            workerHistory.set(`worker.${body.serverId}.${body.id}`, body.prompt);
            return route.fulfill({ json: task }).catch(() => {});
          }
          throw new Error(`Unexpected Worker action: ${body.action}`);
        }
        if (pathname.endsWith("/repos")) {
          assert.ok(query, "never enumerate GitHub repositories");
          assert.ok(Number(page) >= 1);
          if (query === "empty") return route.fulfill({ json: { repos: [], hasMore: false } });
          if (query === "fail") return route.fulfill({ status: 503, json: {} });
          if (query === "octocat") return route.fulfill({ json: { repos: [secondRepo], hasMore: false } });
          await holdSearch;
          return route.fulfill({ json: page === "2" ? { repos: [repo, secondRepo], hasMore: false }
            : { repos: [repo, ...Array.from({ length: 16 }, (_, n) => `example-org/repository-${n + 1}`)], hasMore: true } }).catch(() => {});
        }
        if (pathname.endsWith("/branches")) {
          if (repository === secondRepo) return route.fulfill({ json: { branches: ["release", "trunk"], defaultBranch: "trunk" } });
          if (repository === repo) {
            const branches = query ? ["feature/one", retiredBranch].filter((branch) => branch.includes(query))
              : page === "2" ? [retiredBranch] : ["feature/one", "main"];
            return route.fulfill({ json: { branches, defaultBranch: "main", hasMore: !query && page !== "2" } });
          }
          return route.fulfill({ status: 404, json: {} });
        }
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
      if (pathname === "/api/models") {
        if (searchParams.has("cloud")) local.push(`${pathname}?${searchParams}`);
        return route.fulfill({ json: { models: {}, modelList: [{ id: "fixture", name: "Pi Model", provider: "fixture", input: ["text", "image"] }, { id: "alternate", name: "Alternate Model", provider: "fixture", input: ["text", "image"] }], defaultModel: { provider: "fixture", modelId: "fixture" } } });
      }
      if (pathname === '/api/sessions') return route.fulfill({ json: { sessions: [
        { id: 'fixture-session', cwd: root, path: 'D:/fixture/session.jsonl', created: '2026-01-01T00:00:00.000Z', modified: '2026-01-01T00:00:00.000Z', firstMessage: '工作位置交互预览', messageCount: 1 },
        legacyInfo, cloudChild,
      ], runningSessionIds: [cloudChild.id] } });
      if (pathname === `/api/sessions/${cloudChild.id}`) return route.fulfill({ json: { info: cloudChild, context: {
        messages: [{ role: "user", content: "Member transcript", timestamp: 0 }], entryIds: ["member-entry"],
      }, tree: [], leafId: "member-entry" } });
      if (pathname === '/api/sessions/search') return route.fulfill({ json: { results: [] } });
      if (pathname === "/api/sessions/fixture-session") return route.fulfill({ json: { context: { messages: [], entryIds: [] }, tree: [], leafId: null } });
      if (pathname === `/api/sessions/${remoteSession.sessionId}`) return route.fulfill({ json: { info: legacyInfo, context: {
        messages: [{ role: "user", content: firstSwarmPrompt, timestamp: 0 }], entryIds: ["remote-entry"],
      }, tree: [], leafId: "remote-entry" } });
      if (pathname.startsWith("/api/sessions/worker.")) {
        const prompt = workerHistory.get(pathname.split("/").at(-1));
        if (prompt) return route.fulfill({ json: { context: {
          messages: [{ role: "user", content: prompt, timestamp: 0 }], entryIds: ["worker-entry"],
        }, tree: [], leafId: "worker-entry" } });
      }
      if (/^\/api\/agent\/[^/]+\/lease$/.test(pathname)) return route.fulfill({ status: 403, json: {} });
      if (req.method() === "POST" && pathname === `/api/agent/${remoteSession.sessionId}`) {
        const command = req.postDataJSON();
        if (command.type === "prompt" || command.type === "queue_composer") cloudPrompts.push(command);
        return route.fulfill({ json: { ok: true } });
      }
      if (req.method() === "POST" && pathname.startsWith("/api/agent/")) {
        local.push(pathname);
        return route.fulfill({ status: 403, json: { error: "fixture: execution prevented" } });
      }
      if (pathname === `/api/agent/${remoteSession.sessionId}/events` || /^\/api\/agent\/worker\.[^/]+\/events$/.test(pathname)) return route.fulfill({
        contentType: 'text/event-stream', body: 'data: {"type":"connected","running":false}\n\n',
      });
      if (/\/events$/.test(pathname)) return route.fulfill({ contentType: "text/event-stream", body: "event: close\ndata: {}\n\n" });
      return route.fulfill({ json: { sessions: [], ids: [] } });
    });
    await page.goto(base);
    await page.evaluate((theme) => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
    const input = page.locator(".chat-input-textarea");
    const localInput = input.and(page.locator(":not([aria-label='描述远程任务…'])"));
    const remoteInput = page.getByRole("textbox", { name: "描述远程任务…" });
    const pasted = page.locator(".chat-input-shell img[src^='data:image/'], .chat-input-shell img[src^='blob:']");
    const bar = page.locator(".composer-location-bar");
    page.setDefaultTimeout(5000);
    const localTrigger = bar.getByRole("button", { name: "工作位置: 本机", exact: true });
    const remoteTrigger = bar.getByRole("button", { name: /^工作位置: (远端 USB|网络服务器)$/ });
    const primaryTrigger = remoteTrigger.and(page.locator(`[title="${primary.name}"]`));
    const secondTrigger = remoteTrigger.and(page.locator(`[title="${secondary.name}"]`));
    const projectTrigger = bar.getByRole("button", { name: /^项目: / });
    const branchTrigger = bar.getByRole("button", { name: /^分支: / });
    const locationMenu = page.getByRole("menu", { name: "工作位置", exact: true });
    const projectMenu = page.getByRole("menu", { name: "项目", exact: true });
    const branchMenu = page.getByRole("menu", { name: "分支", exact: true });
    const reposMenu = page.getByRole("menu", { name: "GitHub 仓库", exact: true });
    const repoSearch = reposMenu.getByRole("searchbox", { name: /^搜索 GitHub 仓库/ });
    const branchSearch = branchMenu.getByRole("searchbox", { name: /^搜索分支/ });
    const serverOption = (server) => locationMenu.getByRole("menuitemradio").and(page.locator(`[title="${server.name}"]`));
    const remoteOption = serverOption(primary);
    const locationRows = locationMenu.locator('.workspace-pane > [role^="menuitem"]');
    const defaultBranch = branchTrigger.filter({ hasText: '仓库默认' });
    const refreshServers = async (next, nextRevision) => {
      servers = next;
      revision = nextRevision;
      const refresh = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/cloud/servers");
      await page.evaluate(() => window.dispatchEvent(new Event("pi:cloud-servers-changed")));
      await refresh;
    };
    const send = page.getByRole("button", { name: "发送", exact: true });
    const suffix = `${theme}-${width}.png`;
    await bar.waitFor();
    assert.equal(await bar.getByRole("button").count(), 3);
    const localTab = locationMenu.getByRole("menuitemradio", { name: /^本机/ });
    const worktreeAction = branchMenu.getByRole("menuitem", { name: /^工作树/ });
    const inspectPane = async (menu, name, count = 1) => {
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.locator('.native-popover:visible').count(), count, name);
      const rect = await menu.boundingBox();
      const barRect = await bar.boundingBox();
      assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= width + 1 && rect.y + rect.height <= barRect.y + 1,
        `${name} stays above the composer: ${JSON.stringify({ rect, barRect })}`);
      assert.ok(await menu.locator('.workspace-pane').evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll('[role=menu],[role=listbox]')].every((child) => {
        const box = child.getBoundingClientRect(), pane = el.getBoundingClientRect();
        return box.left >= pane.left - 1 && box.right <= pane.right + 1 && box.top >= pane.top - 1;
      })), `${name} fits in the scroll pane`);
      await menu.screenshot({ path: `${output}/panel-${name}-${suffix}` });
      return [rect.width, rect.height];
    };
    const inspectComposer = async (chips) => {
      await input.focus();
      await page.evaluate(() => document.fonts.ready);
      const geometry = await bar.evaluate((row) => {
        const wrapper = row.parentElement;
        const card = wrapper.querySelector('.chat-composer');
        const editor = card.querySelector('textarea');
        const model = wrapper.querySelector('.model-selector > button, .composer-remote-model');
        const style = getComputedStyle(editor);
        const shell = getComputedStyle(card);
        const bounds = (el) => el.getBoundingClientRect();
        const rowBox = bounds(row), cardBox = bounds(card);
        return {
          count: row.querySelectorAll('.composer-location-chip').length,
          outerFrame: row.closest('.composer-workspace-shell') !== null,
          modelInCard: card.contains(model),
          order: rowBox.bottom <= cardBox.top && bounds(model).top >= cardBox.bottom,
          editor: [style.fontFamily, style.fontSize, style.lineHeight, style.color, bounds(editor).height, shell.borderRadius, shell.borderWidth],
          focused: editor === document.activeElement,
          outline: style.outlineStyle, border: style.borderStyle, resize: style.resize,
          sendSize: [bounds(card.querySelector('.composer-send-button')).width, bounds(card.querySelector('.composer-send-button')).height],
        };
      });
      assert.equal(geometry.count, chips);
      assert.equal(geometry.outerFrame, false, 'no second input frame');
      assert.equal(geometry.modelInCard, false, 'the model is outside the rounded input card');
      assert.ok(geometry.order, 'location, editor and model are aligned in separate rows');
      assert.equal(await page.locator(".chat-composer-controls .chat-project-context").count(), 0);
      assert.equal(geometry.focused, true);
      assert.deepEqual([geometry.outline, geometry.border, geometry.resize], ['none', 'none', 'none']);
      assert.deepEqual(geometry.sendSize, Array(2).fill(width === 320 ? 44 : 36));
      return geometry.editor;
    };
    const localEditor = await inspectComposer(3);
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
        locationRow: ['.composer-location-chip svg', '.composer-location-chip span'].map(cy),
        modelRow: ['.model-selector button svg', '.model-selector button span'].map(cy),
        editorRow: ['.composer-attach-button', '.composer-send-button'].map(cy),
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

    await projectTrigger.press("ArrowDown");
    await projectMenu.getByRole("menuitemradio", { name: "other" }).waitFor();
    await inspectPane(projectMenu, 'local-project');
    await projectMenu.getByRole("menuitem", { name: '打开本地文件夹' }).click();
    await page.waitForFunction(() => document.querySelector("#fixture-settings").textContent === "select-project");
    assert.deepEqual(cloud, []);
    let releaseServers;
    holdServers = new Promise((resolve) => { releaseServers = resolve; });
    await localTrigger.press("ArrowDown");
    await locationMenu.waitFor();
    assert.equal(await localTab.getAttribute("aria-checked"), "true");
    assert.equal(await remoteOption.count(), 0, 'no device row before the enabled catalogue is known');
    await inspectPane(locationMenu, 'servers-loading');
    releaseServers(); holdServers = undefined;
    await remoteOption.waitFor();
    assert.equal(await locationRows.count(), 2, 'local and the one enabled USB device');
    assert.equal(await locationRows.locator('small').count(), 2, 'both locations have descriptions');
    assert.match(await remoteOption.innerText(), /远端 USB/);
    assert.equal(await remoteOption.getAttribute('aria-haspopup'), null);
    const [, singleHeight] = await inspectPane(locationMenu, 'server-single');
    assert.ok(singleHeight < 220, 'location height follows two rows rather than reserving 280px for a search');
    await page.keyboard.press("Escape");
    assert.equal(await localTrigger.evaluate((el) => el === document.activeElement), true);

    const repoOption = (name, menu = projectMenu) => menu.getByRole("menuitemradio", { name: new RegExp(name.replaceAll('/', '\\/')) });
    const searchRequests = () => cloud.filter(({ path }) => path.endsWith('/repos')).length;
    const selectServer = async (trigger, server) => {
      await trigger.click();
      await serverOption(server).click();
      await remoteTrigger.and(page.locator(`[title="${server.name}"]`)).waitFor();
    };
    const backLocal = async (trigger = remoteTrigger) => {
      await trigger.click(); await localTab.click(); await localInput.waitFor();
    };
    const chooseGithub = async () => {
      await selectServer(localTrigger, primary);
      await projectTrigger.click();
      await repoOption(repo).click();
      await projectTrigger.filter({ hasText: repo.split('/')[1] }).waitFor();
    };
    const openRepoSearch = async () => {
      await projectMenu.getByRole('menuitem', { name: /^GitHub 仓库/ }).click();
      await repoSearch.waitFor();
    };
    await selectServer(localTrigger, primary);
    await projectTrigger.click();
    assert.equal(searchRequests(), 0, "switching to the server leads directly to recent projects, without GitHub enumeration");
    await inspectPane(projectMenu, 'recent-empty');
    assert.equal(await projectMenu.getByRole('menuitemradio', { name: '不选项目' }).getAttribute('aria-checked'), 'true');
    assert.equal(await branchTrigger.count(), 0, 'scratch targets do not offer GitHub branches');
    assert.deepEqual(await projectMenu.getByRole('menuitem').allTextContents(), ['GitHub 仓库', '新建远端项目', '从本机克隆']);
    await openRepoSearch();
    await repoSearch.fill('empty');
    await reposMenu.getByText('没有匹配的仓库').waitFor();
    const repoFrame = await inspectPane(reposMenu, 'repos-empty', 2);
    await repoSearch.fill('fail');
    await reposMenu.getByRole('menuitem', { name: '重试', exact: true }).waitFor();
    assert.deepEqual(await inspectPane(reposMenu, 'repos-error', 2), repoFrame);
    let releaseSearch;
    holdSearch = new Promise((resolve) => { releaseSearch = resolve; });
    await repoSearch.fill('example');
    await reposMenu.getByText('正在加载仓库…').waitFor();
    assert.deepEqual(await inspectPane(reposMenu, 'repos-loading', 2), repoFrame);
    releaseSearch(); holdSearch = undefined;
    await repoOption(repo, reposMenu).waitFor();
    assert.deepEqual(await inspectPane(reposMenu, 'repos', 2), repoFrame);
    const scroller = reposMenu.locator('.workspace-pane');
    assert.ok(await scroller.evaluate(el => el.scrollHeight > el.clientHeight && el.parentElement.scrollHeight === el.parentElement.clientHeight), 'only the rows scroll');
    await reposMenu.getByRole('menuitem', { name: '加载更多' }).click();
    await repoOption(secondRepo, reposMenu).waitFor();
    await repoSearch.press('Escape');
    await reposMenu.waitFor({ state: 'hidden' });
    await projectMenu.getByText('本设备暂无最近项目').waitFor();
    await openRepoSearch();
    await repoSearch.fill('example');
    await repoOption(repo, reposMenu).waitFor();
    assert.equal(cloud.filter(({ query, page }) => query === 'example' && page === '1').length, 1, 'reopened search reuses page one');
    await repoOption(repo, reposMenu).click();
    await defaultBranch.waitFor();
    const remoteModel = page.locator('.composer-remote-model');
    await remoteModel.filter({ hasText: workerModels[0] }).waitFor();
    assert.deepEqual(await inspectComposer(3), localEditor, 'local and Worker editor styling matches');
    assert.equal(await localInput.count(), 0, 'local editor is not mounted');
    assert.equal(await remoteInput.inputValue(), '', 'remote composer starts empty');
    assert.equal(await page.getByRole('button', { name: /^环境:/ }).count(), 0);
    assert.equal(await page.getByText(/同一 UID.*不是安全沙箱/).count(), 0);
    assert.equal(cloud.filter(({ path }) => path === '/api/cloud/status').length, 0, 'no legacy Debian status probe');
    assert.deepEqual(probes, [primary.id]);
    await projectTrigger.click();
    assert.equal(await repoOption(repo).getAttribute('aria-checked'), 'true', 'the current recent repository is marked');
    await page.keyboard.press('Escape');
    await branchTrigger.click();
    await branchMenu.getByRole('menuitemradio', { name: '仓库默认' }).waitFor();
    await inspectPane(branchMenu, 'remote-branches');
    await branchMenu.getByRole('menuitem', { name: '加载更多' }).click();
    await branchMenu.getByRole('menuitemradio', { name: retiredBranch }).waitFor();
    await branchSearch.fill('feature');
    await branchMenu.getByRole('menuitemradio', { name: 'feature/one' }).click();
    await branchTrigger.filter({ hasText: 'feature/one' }).waitFor();
    const branches = cloud.filter(({ path }) => path.endsWith('/branches'));
    assert.deepEqual(branches.map(({ query, page }) => [query, page ?? '1']), [[null, '1'], [null, '2'], ['feature', '1']]);
    await backLocal();
    const draft = '!do-not-run-this-local-draft';
    await localInput.fill(draft);
    await selectServer(localTrigger, primary);
    assert.equal(await remoteInput.inputValue(), draft, 'switching to remote preserves the shared local draft');
    await remoteInput.fill('A remote-only draft');
    await remoteInput.press('Control+Enter');
    assert.equal(await send.isDisabled(), true, 'scratch cannot start on a Worker older than 0.6.0');
    await page.getByRole('alert').filter({ hasText: 'Worker 0.6.0' }).waitFor();
    const previewDraft = await remoteInput.inputValue();
    assert.equal(previewDraft, 'A remote-only draft');
    assert.deepEqual(submissions, []);
    await projectTrigger.click();
    await page.keyboard.press('Escape');
    assert.equal(await projectTrigger.evaluate(el => el === document.activeElement), true);
    assert.equal(await remoteInput.inputValue(), previewDraft);
    await projectTrigger.click();
    await repoOption(repo).click();
    await defaultBranch.waitFor();
    await remoteModel.filter({ hasText: workerModels[0] }).click();
    assert.deepEqual(await page.getByRole('option').allTextContents(), workerModels, 'model list is from Worker probe only');
    await page.getByRole('option', { name: workerModels[1], exact: true }).click();
    await remoteModel.filter({ hasText: workerModels[1] }).waitFor();
    await page.screenshot({ path: `${output}/remote-${suffix}` });
    await projectTrigger.click();
    await openRepoSearch();
    await repoSearch.fill('octocat');
    await repoOption(secondRepo, reposMenu).click();
    await projectTrigger.filter({ hasText: secondRepo.split('/')[1] }).waitFor();
    await defaultBranch.waitFor();
    assert.equal(await remoteInput.inputValue(), previewDraft);
    assert.match(await remoteModel.innerText(), /fixture-worker\/vision/);

    await refreshServers([primary, secondary, hidden], 'multiple');
    await primaryTrigger.click();
    await serverOption(secondary).waitFor();
    assert.equal(await locationRows.count(), 3, 'USB and network devices appear as distinct locations');
    assert.match(await serverOption(secondary).innerText(), /网络服务器/);
    assert.equal(await serverOption(primary).getAttribute('aria-checked'), 'true');
    assert.equal(await serverOption(hidden).count(), 0);
    await inspectPane(locationMenu, 'servers');
    await serverOption(secondary).press('Escape');
    await locationMenu.waitFor({ state: 'hidden' });
    assert.equal(await primaryTrigger.evaluate((el) => el === document.activeElement), true);
    await primaryTrigger.press('ArrowDown');

    let releaseProbe;
    holdProbe = new Promise((resolve) => { releaseProbe = resolve; });
    try {
      const probeRequest = page.waitForRequest((req) => new URL(req.url()).pathname === '/api/cloud/worker'
        && req.postDataJSON().action === 'probe' && req.postDataJSON().serverId === secondary.id);
      await serverOption(secondary).click();
      await probeRequest;
      await secondTrigger.waitFor();
      assert.equal(await remoteInput.inputValue(), previewDraft);
      await projectTrigger.click();
      await projectMenu.getByText('本设备暂无最近项目').waitFor();
      assert.equal(await repoOption(secondRepo).count(), 0, 'a recent project on USB is not a recent on the network server');
      await openRepoSearch();
      await repoSearch.fill('octocat');
      await repoOption(secondRepo, reposMenu).click();
      await defaultBranch.waitFor();
      assert.equal(await send.isDisabled(), true, 'a pending probe cannot authorize a send');
      await refreshServers([primary, { ...secondary, enabled: false }, hidden], 'disabled');
      await page.getByRole('alert').filter({ hasText: '当前服务器不可用' }).waitFor();
      await page.waitForFunction(() => window.lastProbeSignal?.aborted);
    } finally {
      releaseProbe();
      holdProbe = undefined;
    }
    assert.equal(await remoteModel.isDisabled(), true);
    assert.equal(await send.isDisabled(), true);
    assert.equal(await localInput.count(), 0, 'disabling a selected server never mounts the local composer');
    assert.ok(cloud.every(({ path, method, marker }) => method === (path === '/api/cloud/worker' ? 'POST' : 'GET') && marker === 'status'));
    assert.deepEqual(await page.evaluate(() => window.cloudCacheModes), cloud.map(() => 'no-store'));
    assert.deepEqual(local, [], 'no local dispatch or legacy cloud model lookup from the Worker editor');

    await backLocal(secondTrigger);
    assert.equal(await localInput.inputValue(), previewDraft, 'switching back to local preserves edits made remotely');
    assert.equal(await send.isEnabled(), true);
    {
      await branchTrigger.click();
      const branchPanel = page.getByRole('menu', { name: '切换分支', exact: true });
      await branchPanel.getByRole('menuitem', { name: 'fixture-branch' }).waitFor();
      await page.screenshot({ path: `${output}/local-branches-${suffix}` });
      assert.ok(await branchPanel.evaluate(el => Boolean(el.closest('.workspace-picker .workspace-pane'))), 'branches must stay in the branch popup');
      const gitFrame = await inspectPane(branchMenu, 'branches');
      await branchPanel.getByRole('menuitem', { name: /从远端拉取/ }).click();
      await branchPanel.getByText('origin/example').waitFor();
      assert.deepEqual(await inspectPane(branchMenu, 'fetch'), gitFrame);
      await worktreeAction.click();
      await page.getByRole('menu', { name: '切换工作树' }).locator('.sidebar-project-context-menu-back').press('ArrowLeft');
      await branchPanel.waitFor();
      await localTrigger.click();
      await remoteOption.waitFor();
      assert.equal(await branchPanel.count(), 0);
      await page.keyboard.press('Escape');
      for (const name of ['fixture-branch', 'main']) {
        await branchTrigger.click();
        await branchPanel.getByRole('menuitem', { name, exact: true }).click();
        await branchMenu.waitFor({ state: 'hidden' });
        await branchTrigger.filter({ hasText: name }).waitFor();
      }
      assert.deepEqual(switched, ['fixture-branch', 'main']);
      await branchTrigger.click();
      await worktreeAction.click();
      const addTree = page.getByRole('menu', { name: '切换工作树' }).getByRole('menuitem', { name: /新建工作树/ });
      await addTree.waitFor();
      await inspectPane(branchMenu, 'worktrees');
      await addTree.click();
      const combo = page.getByRole('combobox', { name: /分支/ });
      await combo.waitFor();
      await localTrigger.click();
      await remoteOption.waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await combo.count(), 0);
      await branchTrigger.click();
      await worktreeAction.click();
      await addTree.click();
      const newTreeFrame = await inspectPane(branchMenu, 'new-tree');
      await combo.press('ArrowDown');
      await combo.press('Escape');
      await combo.press('Escape');
      await addTree.click();
      await page.getByRole('menu', { name: '新建工作树' }).locator('.sidebar-project-context-menu-back').click();
      await addTree.click();
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await addTree.click();
      await combo.fill('fixture');
      assert.deepEqual(await inspectPane(branchMenu, 'filtered'), newTreeFrame);
      await page.getByRole('option', { name: 'fixture-branch' }).click();
      await page.getByRole('button', { name: '创建', exact: true }).click();
      await branchTrigger.filter({ hasText: 'fixture-branch' }).click();
      await branchPanel.getByRole('menuitem', { name: 'fixture-branch' }).waitFor();
      assert.deepEqual(created, [{ cwd: root, branch: 'fixture-branch' }]);
      await worktreeAction.click();
      await page.getByRole('menu', { name: '切换工作树' }).getByRole('menuitem', { name: /^main/ }).click();
      await branchTrigger.filter({ hasText: 'main' }).click();
      await localInput.click();
      assert.equal(await branchMenu.count(), 0);
      await projectTrigger.click();
      await projectMenu.getByRole('menuitemradio', { name: 'other', exact: true }).click();
      await projectTrigger.filter({ hasText: 'other' }).click();
      await projectMenu.getByRole('menuitemradio', { name: 'acme-web', exact: true }).click();
    }
    const editBinding = async (action, query, name) => {
      await projectTrigger.click();
      await projectMenu.getByRole('menuitem', { name: action }).click();
      const binding = page.getByRole('menu', { name: action, exact: true });
      await binding.getByRole('searchbox').fill(query);
      await repoOption(name, binding).click();
      await projectMenu.waitFor({ state: 'hidden' });
    };
    const repoRequestsBeforeBinding = searchRequests();
    await editBinding('绑定 GitHub 仓库', 'octocat', secondRepo);
    await selectServer(localTrigger, primary);
    await projectTrigger.filter({ hasText: '不选项目' }).waitFor();
    assert.equal(await branchTrigger.count(), 0, 'switching devices never matches a linked local project');
    await projectTrigger.click();
    await projectMenu.getByRole('menuitem', { name: '从本机克隆' }).press('ArrowRight');
    const cloneMenu = page.getByRole('menu', { name: '从本机克隆', exact: true });
    await inspectPane(cloneMenu, 'clone', 2);
    const cloneSource = cloneMenu.getByRole('menuitem', { name: `acme-web ${secondRepo}` });
    await cloneSource.click();
    await projectTrigger.filter({ hasText: 'second' }).waitFor();
    await backLocal();
    await editBinding('更换绑定仓库', 'example', repo);
    assert.equal(searchRequests(), repoRequestsBeforeBinding, 'binding uses cached search results and cloning uses only its explicit link');
    await chooseGithub();
    await defaultBranch.waitFor();
    await branchTrigger.click();
    await branchMenu.getByRole('menuitem', { name: '加载更多' }).click();
    await branchMenu.getByRole('menuitemradio', { name: retiredBranch }).click();
    await branchTrigger.filter({ hasText: retiredBranch }).waitFor();
    await backLocal();
    workerVersion = '0.6.0';
    const beforeReload = cloud.length;
    await page.reload();
    await page.evaluate((theme) => document.documentElement.classList.toggle('dark', theme === 'dark'), theme);
    await projectTrigger.click();
    await projectMenu.getByRole('menuitemradio', { name: /^acme-web/ }).locator(`[title="${repo}"]`).waitFor();
    await projectMenu.getByRole('menuitem', { name: '解除绑定' }).click();
    assert.equal(await projectMenu.getByRole('menuitemradio', { name: /^acme-web/ }).locator(`[title="${repo}"]`).count(), 0);
    await page.keyboard.press('Escape');
    await chooseGithub();
    await defaultBranch.waitFor();
    await remoteModel.filter({ hasText: workerModels[1] }).waitFor();
    assert.equal(searchRequests(), repoRequestsBeforeBinding, 'recent repositories survive reload without a GitHub search');
    assert.equal(cloud.slice(beforeReload).filter(({ path }) => path.endsWith('/branches')).length, 0, 'a newly chosen repository starts at its default without a branch lookup');
    await backLocal();
    await projectTrigger.click();
    await projectMenu.getByRole('menuitemradio', { name: '不选项目' }).click();
    await projectTrigger.filter({ hasText: '不选项目' }).waitFor();
    await inspectComposer(2);
    await page.screenshot({ path: `${output}/local-no-project-${suffix}` });
    await projectTrigger.click();
    assert.equal(await projectMenu.getByRole('menuitemradio', { name: '不选项目' }).getAttribute('aria-checked'), 'true');
    await projectMenu.getByRole('menuitemradio', { name: 'acme-web' }).click();
    await branchTrigger.waitFor();
    await localInput.fill(draft);
    await localInput.evaluate((el) => {
      const data = new DataTransfer();
      data.setData('text/plain', 'Fixture local file must never be sent remotely. '.repeat(400));
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    });
    const localFiles = page.locator('.composer-file-chip');
    await localFiles.waitFor();
    await chooseGithub();
    assert.equal(await localFiles.count(), 0, 'local files must not appear in the remote composer');
    const pasteImage = (input) => input.evaluate((el, png) => {
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(atob(png), (char) => char.charCodeAt(0))], 'pasted.png', { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    }, png);
    await pasteImage(remoteInput);
    await pasted.first().waitFor();
    await backLocal();
    await pasted.first().waitFor();
    await localFiles.waitFor();
    assert.equal(await localInput.inputValue(), draft);
    await pasteImage(localInput);
    await pasted.nth(1).waitFor();
    await chooseGithub();
    assert.equal(await remoteInput.inputValue(), draft);
    await pasted.nth(1).waitFor();
    await remoteModel.filter({ hasText: workerModels[1] }).waitFor();
    for (const localOnly of [draft, '<attached_file>fixture.txt</attached_file>', '<referenced-session>fixture-session</referenced-session>']) {
      await remoteInput.fill(localOnly);
      assert.equal(await send.isDisabled(), true, 'local shell commands, file markers and session references cannot be sent to a Worker');
      await remoteInput.press('Control+Enter');
      assert.equal(await remoteInput.inputValue(), localOnly, 'a blocked local-only draft stays intact');
    }
    assert.deepEqual(submissions, []);
    await remoteInput.fill('/swa');
    assert.equal(await page.getByRole('button', { name: /启动云端协作/ }).count(), 0, 'Worker starts do not offer legacy swarm completion');
    assert.equal(await send.isEnabled(), true, 'a slash-prefixed Worker prompt is ordinary text');
    assert.equal(await remoteInput.getAttribute('placeholder'), '描述远程任务…');
    await remoteInput.fill(firstWorkerPrompt);
    assert.equal(await projectTrigger.getAttribute('title'), repo, 'the full repository identity is available even on a narrow chip');
    assert.equal(await projectTrigger.innerText(), width === 320 ? repo.split('/')[1] : repo);
    assert.equal(await branchTrigger.getAttribute('title'), '仓库默认');
    assert.ok(await branchTrigger.locator('span').evaluate(el => el.scrollWidth <= el.clientWidth), 'long repository names do not truncate the default branch');
    await page.screenshot({ path: `${output}/ready-${suffix}` });

    await remoteInput.evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true, ctrlKey: true })));
    assert.deepEqual(submissions, [], "IME confirmation must not send");
    await send.click();
    await page.getByRole("alert").filter({ hasText: "无法确认远程消息" }).waitFor();
    const retry = page.getByRole("button", { name: "重试发送", exact: true });
    assert.equal(await remoteInput.inputValue(), firstWorkerPrompt);
    await retry.click();
    await page.getByRole("alert").filter({ hasText: "Fixture: model unavailable" }).waitFor();
    assert.equal(await remoteInput.inputValue(), firstWorkerPrompt);
    await pasted.nth(1).waitFor();
    await page.screenshot({ path: `${output}/retry-${suffix}` });

    let releaseSubmit;
    holdSubmit = new Promise((resolve) => { releaseSubmit = resolve; });
    const openWorkerSession = page.waitForRequest((req) => new URL(req.url()).pathname.startsWith('/api/sessions/worker.'));
    try {
      await retry.evaluate((button) => { button.click(); button.click(); });
      await page.locator('fieldset[aria-busy=true] .chat-input-textarea').waitFor();
      assert.equal(await page.locator('.composer-send-button').isDisabled(), true);
      assert.equal(await primaryTrigger.isDisabled(), true);
      assert.ok(await remoteInput.isDisabled(), 'an in-flight remote send locks the editor');
    } finally { releaseSubmit(); holdSubmit = undefined; }
    const workerId = `worker.${primary.id}.${submissions[0].id}`;
    assert.equal(new URL((await openWorkerSession).url()).pathname, `/api/sessions/${workerId}`);
    await page.waitForFunction((id) => document.querySelector("#fixture-session").textContent === id, workerId);
    assert.equal(await bar.count(), 0, 'the callback opens a real Worker conversation, not a new composer');
    const workerMessage = page.getByText('Implement the Worker fixture feature', { exact: true });
    await workerMessage.waitFor();
    assert.equal(await workerMessage.count(), 1);
    assert.match(submissions[0].id, /^[\da-f-]{36}$/i);
    const expected = { serverId: primary.id, action: 'start', id: submissions[0].id, repo, base: '', manualBranch: true, model: workerModels[1], prompt: firstWorkerPrompt,
      images: Array(2).fill({ type: 'image', mimeType: 'image/png', data: png }) };
    assert.deepEqual(submissions, [expected, expected, expected], 'retries keep the Worker task ID; double-click sends at most once');
    const callbackSessions = async () => JSON.parse(await page.locator('#fixture-worker-sessions').textContent());
    const callbacks = await callbackSessions();
    assert.equal(callbacks.length, 1, 'onWorkerSessionCreated fires once');
    assert.equal(callbacks[0].source, 'worker');
    assert.equal(callbacks[0].id, workerId);
    assert.deepEqual(callbacks[0].worker, { serverId: primary.id, serverName: primary.name, taskId: expected.id, repo, branch: '', base: 'main',
      model: workerModels[1], state: 'completed', offline: false, projectsCapable: true });
    assert.deepEqual(legacyStarts, [], 'Worker start must not POST /api/cloud/sessions');
    assert.deepEqual(local, [], 'opening the resulting session must not send the message again locally');
    await page.screenshot({ path: `${output}/worker-session-${suffix}` });

    await page.locator('#fixture-legacy-history').evaluate((button) => button.click());
    await page.getByText(/\/swarm Implement the fixture feature/).waitFor();
    assert.equal(await page.getByText(/\/swarm Implement the fixture feature/).count(), 1);
    await input.fill('/swa');
    await page.getByRole('button', { name: /启动云端协作/ }).waitFor();
    await input.press('Tab');
    assert.equal(await input.inputValue(), '/swarm ');
    for (const invalid of ['/swarm ', `/swarm ${'a'.repeat(8001)}`]) {
      await input.fill(invalid);
      assert.equal(await send.isDisabled(), true);
      await input.press('Control+Enter');
      assert.equal(await input.inputValue(), invalid, 'an invalid legacy swarm submission leaves the draft intact');
    }
    assert.deepEqual(cloudPrompts, [], 'invalid swarm prompts are never dispatched');
    const board = page.locator('.cloud-swarm');
    const boardToggle = board.getByRole('button', { name: /留言板/ });
    await boardToggle.waitFor();
    assert.equal(await boardToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await board.getByText('board check', { exact: false }).count(), 0);
    await input.fill('/swarm board');
    await send.click();
    await board.getByText('board check', { exact: false }).waitFor();
    assert.equal(await boardToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await input.inputValue(), '');
    await page.screenshot({ path: `${output}/debian-board-${suffix}` });
    assert.deepEqual(cloudPrompts, [], 'opening the board never sends a prompt');
    assert.equal(submissions.length, 3, 'opening the board never starts a cloud task');
    assert.deepEqual(local, [], 'opening the board never falls back to a local action');

    await board.getByRole('button', { name: /@api/ }).click();
    await page.getByText('Member transcript', { exact: true }).waitFor();
    await page.getByText('协作成员会话仅供查看。请在云端主会话发送消息。', { exact: true }).waitFor();
    assert.equal(await input.count(), 0, 'cloud members do not accept direct prompts');
    assert.equal(await board.count(), 0, 'the board is shown only on the main cloud session');
    const mainRow = page.locator('aside [role=treeitem]').filter({ has: page.getByText('Cloud swarm', { exact: true }) });
    const memberRow = page.locator('aside [role=treeitem]').filter({ has: page.getByText('API member', { exact: true }) });
    assert.equal(await mainRow.locator('[data-mark=cloud]').count(), 1);
    assert.equal(await mainRow.locator('[data-mark=spinner]').count(), 1, 'the cloud glyph does not replace family running state');
    await memberRow.waitFor({ state: 'attached' });
    assert.equal(await memberRow.locator('[data-mark=cloudAgent]').count(), 1);
    assert.equal(await memberRow.locator('[data-mark=spinner]').count(), 1);
    assert.equal(await memberRow.evaluate((row) => row.closest('[data-session-depth]').dataset.sessionDepth), '1', 'the member nests under its main cloud session');
    await mainRow.evaluate((row) => row.click());
    await input.waitFor();
    await memberRow.evaluate((row) => row.click());
    await page.getByText('Member transcript', { exact: true }).waitFor();
    assert.equal(await input.count(), 0, 'opening a member from the sidebar is read-only too');
    await mainRow.evaluate((row) => row.click());
    await input.waitFor();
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
    assert.equal(await pasted.count(), 0, 'the initial images are not in the follow-up draft');
    await pasteImage(input);
    await pasted.waitFor();
    assert.equal(await pasted.count(), 1, 'an existing remote task accepts image follow-ups');
    assert.equal(await localFiles.count(), 0);
    await input.fill(followupSwarmPrompt);
    const followupResponse = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === `/api/agent/${remoteSession.sessionId}`
      && response.request().postDataJSON()?.type === 'prompt');
    await send.click();
    await followupResponse;
    await page.waitForFunction(() => document.querySelector('.chat-input-textarea')?.value === '');
    assert.deepEqual(cloudPrompts, [{ type: 'prompt', message: followupSwarmPrompt,
      images: [{ type: 'image', mimeType: 'image/png', data: png }] }], 'the existing cloud session receives the original /swarm prompt once');
    await page.locator("#fixture-new").evaluate((button) => button.click());
    await input.waitFor();
    assert.equal(await localInput.inputValue(), '', 'a successful remote submission clears the sent shared text');
    assert.equal(await pasted.count(), 0, 'a successful remote submission clears the sent shared images');
    await localFiles.waitFor();
    await chooseGithub();
    assert.equal(await remoteInput.inputValue(), '', 'successful send clears only the remote draft');
    assert.equal(await pasted.count(), 0);
    await remoteModel.filter({ hasText: workerModels[1] }).waitFor();
    await remoteInput.fill('A separate remote submission');
    holdSubmit = new Promise((resolve) => { releaseSubmit = resolve; });
    const isStart = (req) => new URL(req.url()).pathname === '/api/cloud/worker' && req.postDataJSON().action === 'start';
    try {
      const startRequest = page.waitForRequest(isStart);
      await send.click();
      await startRequest;
      await page.locator('#fixture-existing').evaluate((button) => button.click());
      await localInput.waitFor();
      await input.fill('A normal existing-session draft');
      const staleResponse = page.waitForResponse((response) => isStart(response.request()));
      releaseSubmit();
      await (await staleResponse).finished();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.locator('#fixture-session').textContent(), 'fixture-session', 'a late cloud result must not hijack existing-session navigation');
      assert.equal(await input.inputValue(), 'A normal existing-session draft');
      assert.deepEqual(await callbackSessions(), callbacks, 'a stale start must not call onWorkerSessionCreated');
      assert.notEqual(submissions[3].id, expected.id, 'a new prompt gets a new Worker task ID');
    } finally { releaseSubmit(); holdSubmit = undefined; }
    assert.equal(await bar.count(), 0);
    assert.equal(await send.isEnabled(), true, 'leaving the Worker start for an existing session must not leave it blocked');

    const newLocal = async () => {
      await page.locator('#fixture-new').evaluate((button) => button.click());
      await localTrigger.waitFor();
    };
    const startWorkspace = async (prompt) => {
      const request = page.waitForRequest((req) => new URL(req.url()).pathname === '/api/cloud/worker' && req.postDataJSON().action === 'start');
      await remoteInput.fill(prompt);
      await send.click();
      const start = (await request).postDataJSON();
      await page.waitForFunction((id) => document.querySelector('#fixture-session').textContent.endsWith(id), start.id);
      return start;
    };
    await newLocal();
    workerVersion = '0.5.0';
    await refreshServers([primary, secondary, hidden], 'old');
    await chooseGithub();
    const legacyGithub = await startWorkspace('Send to an older Worker');
    assert.equal(legacyGithub.repo, repo);
    assert.equal(legacyGithub.base, '');
    assert.equal('workspaceKind' in legacyGithub || 'manualBranch' in legacyGithub, false, 'old Worker gets the legacy GitHub request');

    await newLocal();
    await selectServer(localTrigger, primary);
    const gitCallsBefore = cloud.filter(({ path }) => path.endsWith('/branches') || path.endsWith('/repos')).length;
    await projectTrigger.click();
    await projectMenu.getByRole('menuitem', { name: '新建远端项目' }).click();
    const createDialog = page.getByRole('dialog', { name: '新建远端项目' });
    await createDialog.getByRole('textbox', { name: '项目名称' }).fill('联调工作区');
    await createDialog.getByRole('button', { name: '继续' }).click();
    await page.getByRole('dialog', { name: 'GitHub 仓库' }).getByRole('button', { name: '跳过 GitHub' }).click();
    await projectTrigger.filter({ hasText: '联调工作区' }).waitFor();
    assert.equal(await branchTrigger.count(), 0);
    await remoteInput.fill('Persistent folder prompt');
    const countBefore = submissions.length;
    await remoteInput.press('Control+Enter');
    await page.getByRole('alert').filter({ hasText: 'Worker 0.6.0' }).waitFor();
    assert.equal(await send.isDisabled(), true);
    assert.equal(submissions.length, countBefore);
    workerVersion = '0.6.0';
    // Refresh both the chat and the sidebar catalogues; the old probe cannot authorize the start.
    const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/cloud/servers');
    servers = [primary, hidden]; revision = 'workspace-worker';
    await page.evaluate(() => window.dispatchEvent(new Event('pi:cloud-servers-changed')));
    await refreshed;
    const folderStart = await startWorkspace('Persistent folder prompt');
    assert.match(folderStart.repo, new RegExp(`^pi-workspace/${uuid}$`));
    assert.equal(folderStart.workspaceKind, 'folder');
    assert.equal(folderStart.base, '');
    assert.equal('manualBranch' in folderStart, false);

    await newLocal();
    await selectServer(localTrigger, primary);
    await projectTrigger.click();
    await projectMenu.getByRole('menuitemradio', { name: '联调工作区' }).click();
    await projectTrigger.filter({ hasText: '联调工作区' }).click();
    await projectMenu.getByRole('menuitemradio', { name: '不选项目' }).click();
    await projectTrigger.filter({ hasText: '不选项目' }).waitFor();
    assert.equal(await branchTrigger.count(), 0);
    const scratchStart = await startWorkspace('Scratch prompt');
    assert.match(scratchStart.repo, new RegExp(`^pi-scratch/${uuid}$`));
    assert.equal(scratchStart.workspaceKind, 'scratch');
    assert.equal(scratchStart.base, '');
    assert.equal('manualBranch' in scratchStart, false);
    assert.equal(cloud.filter(({ path }) => path.endsWith('/branches') || path.endsWith('/repos')).length, gitCallsBefore,
      'creating or starting non-GitHub workspaces never contacts the GitHub picker API');

    assert.deepEqual(legacyStarts, [], 'opening old history and board never calls the legacy creation endpoint');
    assert.deepEqual(local, [], 'no remote flow may fall back to a local send');
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`PASS: local/USB/network locations, per-device projects, manual clone, folder/scratch and legacy Worker modes, GitHub search/cache/bindings, stale probe/start, composer geometry, draft/files/images and legacy Debian history (4 view/theme pairs). Screenshots: ${output}`);
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
