import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { captureEditor } from "./composer-geometry.mjs";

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
const primary = { id: "10000000-0000-4000-8000-000000000001", name: "工作室 ARM 开发服务器", sshHost: "honor-dev", enabled: true };
const secondary = { id: "fixture-b", name: "实验室服务器", sshHost: "fixture-alias-b", enabled: true };
const hidden = { id: "fixture-disabled", name: "已停用的机器", sshHost: "fixture-alias-disabled", enabled: false };

try {
  for (const theme of ["light", "dark"]) for (const width of [1280, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 720 }, colorScheme: theme, hasTouch: width === 320, isMobile: width === 320, reducedMotion: "reduce" });
    const cloud = [], local = [], created = [], submissions = [], cloudPrompts = [], errors = [];
    const firstSwarmPrompt = '  /swarm Implement the fixture feature\n\n  Keep @scope/pkg unchanged.  ';
    const followupSwarmPrompt = '  /swarm Review @scope/pkg and #"literal"\n  Preserve indentation.  ';
    let worktrees = branchFixture.worktrees;
    const switched = [];
    let servers = [primary, secondary, hidden], revision = "initial";
    let holdStatus, holdSubmit, holdSearch, holdServers, allHealthy = false;
    let includeRetiredBranch = true;
    const remoteSession = { sessionId: "remote-fixture-session", cwd: "D:/fixture/cloud-workspaces/0123456789abcdef", task: "0123456789abcdef" };
    const cloudChild = { id: "remote-fixture-member", cwd: remoteSession.cwd, path: "/fixture/member.jsonl",
      name: "API member", firstMessage: "Review API", created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", messageCount: 1,
      relation: { kind: "subagent", parentSessionId: remoteSession.sessionId, status: "running", profile: "api" } };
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
          if (width === 320) return route.fulfill({ json: { online: false, worker: false, vpn: false, debian: false, docker: false,
            controllerIssue: "not-configured" } });
          return route.fulfill({ json: { online: width === 1280, worker: theme === "light", vpn: true, debian: true, docker: false } });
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
            const branches = query ? ["feature/one", ...(includeRetiredBranch ? [retiredBranch] : [])].filter((branch) => branch.includes(query))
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
      if (pathname === "/api/models") return route.fulfill({ json: { models: {}, modelList: [{ id: "fixture", name: "Pi Model", provider: "fixture", input: ["text", "image"] }, { id: "alternate", name: "Alternate Model", provider: "fixture", input: ["text", "image"] }], defaultModel: { provider: "fixture", modelId: "fixture" } } });
      if (pathname === '/api/sessions') return route.fulfill({ json: { sessions: [
        { id: 'fixture-session', cwd: root, path: 'D:/fixture/session.jsonl', created: '2026-01-01T00:00:00.000Z', modified: '2026-01-01T00:00:00.000Z', firstMessage: '工作位置交互预览', messageCount: 1 },
        { ...cloudChild, id: remoteSession.sessionId, cwd: remoteSession.cwd, relation: undefined, name: 'Cloud swarm' }, cloudChild,
      ], runningSessionIds: [cloudChild.id] } });
      if (pathname === `/api/sessions/${cloudChild.id}`) return route.fulfill({ json: { info: cloudChild, context: {
        messages: [{ role: "user", content: "Member transcript", timestamp: 0 }], entryIds: ["member-entry"],
      }, tree: [], leafId: "member-entry" } });
      if (pathname === '/api/sessions/search') return route.fulfill({ json: { results: [] } });
      if (pathname === "/api/sessions/fixture-session") return route.fulfill({ json: { context: { messages: [], entryIds: [] }, tree: [], leafId: null } });
      if (pathname === `/api/sessions/${remoteSession.sessionId}`) return route.fulfill({ json: { sessionId: remoteSession.sessionId, context: {
        messages: [{ role: "user", content: submissions.at(-1).message, timestamp: 0 }], entryIds: ["remote-entry"],
      }, tree: [], leafId: "remote-entry" } });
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
      if (pathname === `/api/agent/${remoteSession.sessionId}/events`) return route.fulfill({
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
    const localTrigger = page.getByRole("button", { name: "工作位置: 本地" });
    const remoteTrigger = page.getByRole("button", { name: `工作位置: ${primary.name}` });
    const secondTrigger = page.getByRole("button", { name: `工作位置: ${secondary.name}` });
    const projectTrigger = bar.getByRole("button", { name: /^项目: / });
    const branchTrigger = bar.getByRole("button", { name: /^分支: / });
    const locationMenu = page.getByRole("menu", { name: "工作位置", exact: true });
    const projectMenu = page.getByRole("menu", { name: "项目", exact: true });
    const branchMenu = page.getByRole("menu", { name: "分支", exact: true });
    const repoSearch = projectMenu.getByRole("searchbox", { name: /^搜索 GitHub 仓库/ });
    const branchSearch = branchMenu.getByRole("searchbox", { name: /^搜索分支/ });
    const serverOption = (server) => locationMenu.getByRole("menuitemradio", { name: server.name, exact: true });
    const send = page.getByRole("button", { name: "发送", exact: true });
    const suffix = `${theme}-${width}.png`;
    await bar.waitFor();
    assert.equal(await bar.getByRole("button").count(), 3);
    const localEditor = await captureEditor(page);
    const localTab = locationMenu.getByRole("menuitemradio", { name: "本地", exact: true });
    const worktreeAction = branchMenu.getByRole("menuitem", { name: /^工作树/ });
    const inspectPane = async (menu, name) => {
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.locator('.native-popover:visible').count(), 1, name);
      const rect = await menu.boundingBox();
      assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= width + 1 && rect.y + rect.height <= (await bar.boundingBox()).y + 1, `${name} stays above the composer`);
      assert.ok(await menu.locator('.workspace-pane').evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll('[role=menu],[role=listbox]')].every((child) => {
        const box = child.getBoundingClientRect(), pane = el.getBoundingClientRect();
        return box.left >= pane.left - 1 && box.right <= pane.right + 1 && box.top >= pane.top - 1;
      })), `${name} fits in the scroll pane`);
      await menu.screenshot({ path: `${output}/panel-${name}-${suffix}` });
      return [rect.width, rect.height];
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

    await projectTrigger.press("ArrowDown");
    await projectMenu.getByRole("menuitemradio", { name: "other" }).waitFor();
    const frame = await inspectPane(projectMenu, 'local-project');
    await projectMenu.getByRole("menuitem", { name: /切换项目/ }).click();
    await page.waitForFunction(() => document.querySelector("#fixture-settings").textContent === "select-project");
    assert.deepEqual(cloud, []);
    let releaseServers;
    holdServers = new Promise((resolve) => { releaseServers = resolve; });
    await localTrigger.press("ArrowDown");
    await locationMenu.waitFor();
    assert.equal(await localTab.getAttribute("aria-checked"), "true");
    assert.deepEqual(await inspectPane(locationMenu, 'servers-loading'), frame);
    releaseServers(); holdServers = undefined;
    await serverOption(primary).waitFor();
    await serverOption(secondary).waitFor();
    assert.equal(await serverOption(hidden).count(), 0);
    assert.deepEqual(await inspectPane(locationMenu, 'servers'), frame);
    const folder = locationMenu.getByRole("menuitem", { name: /打开远程文件夹/ });
    assert.match(await folder.getAttribute("title"), /暂不可用/);
    assert.equal(await folder.isDisabled(), true);
    await folder.evaluate((button) => button.click());
    assert.equal(await localInput.count(), 1, "folder placeholder cannot switch to an executable session");
    await page.keyboard.press("Escape");
    assert.equal(await localTrigger.evaluate((el) => el === document.activeElement), true);
    await localTrigger.click();
    await locationMenu.getByRole("menuitem", { name: "管理服务器…" }).click();
    await page.waitForFunction(() => document.querySelector("#fixture-settings").textContent === "servers");

    const repoOption = (name) => projectMenu.getByRole("menuitemradio", { name: new RegExp(name.replaceAll('/', '\\/')) });
    const searchRequests = () => cloud.filter(({ path }) => path.endsWith('/repos')).length;
    const selectServer = async (trigger, server) => { await trigger.click(); await serverOption(server).click(); };
    const backLocal = async (trigger = remoteTrigger) => {
      await trigger.click(); await localTab.click(); await localInput.waitFor();
    };
    const chooseGithub = async () => {
      await selectServer(localTrigger, primary);
      await repoOption(repo).click();
      await remoteTrigger.waitFor();
    };
    await selectServer(localTrigger, primary);
    await repoSearch.waitFor();
    assert.equal(searchRequests(), 0, "switching to the server leads directly to recent projects, without GitHub enumeration");
    assert.deepEqual(await inspectPane(projectMenu, 'recent-empty'), frame);
    if (width === 1280 && theme === 'light') {
      // Reproduce the original layout regression without changing production CSS.
      const bad = await page.addStyleTag({ content: '.workspace-picker { height: fit-content !important; }' });
      try {
        const rect = await projectMenu.boundingBox();
        assert.notDeepEqual([rect.width, rect.height], frame, 'the size gate must catch a content-sized popover');
      } finally { await bad.evaluate(el => el.remove()); }
    }
    await repoSearch.fill('empty');
    await projectMenu.getByText('没有匹配的仓库').waitFor();
    assert.deepEqual(await inspectPane(projectMenu, 'repos-empty'), frame);
    await repoSearch.fill('fail');
    await projectMenu.getByRole('menuitem', { name: '重试', exact: true }).waitFor();
    assert.deepEqual(await inspectPane(projectMenu, 'repos-error'), frame);
    let releaseSearch;
    holdSearch = new Promise((resolve) => { releaseSearch = resolve; });
    await repoSearch.fill('example');
    await projectMenu.getByText('正在加载仓库…').waitFor();
    assert.deepEqual(await inspectPane(projectMenu, 'repos-loading'), frame);
    releaseSearch(); holdSearch = undefined;
    await repoOption(repo).waitFor();
    assert.deepEqual(await inspectPane(projectMenu, 'repos'), frame);
    const scroller = projectMenu.locator('.workspace-pane');
    assert.ok(await scroller.evaluate(el => el.scrollHeight > el.clientHeight && el.parentElement.scrollHeight === el.parentElement.clientHeight), 'only the rows scroll');
    await projectMenu.getByRole('menuitem', { name: '加载更多' }).click();
    await repoOption(secondRepo).waitFor();
    await repoSearch.fill('');
    await projectMenu.getByText('暂无最近使用的仓库').waitFor();
    await repoSearch.fill('example');
    await repoOption(repo).waitFor();
    assert.equal(cloud.filter(({ query, page }) => query === 'example' && page === '1').length, 1, 'reopened search reuses page one');
    await repoOption(repo).click();
    await remoteTrigger.waitFor();
    assert.equal(await bar.getByRole('button').count(), 3);
    assert.equal(await localInput.count(), 0, 'local editor is not mounted');
    assert.equal(await remoteInput.inputValue(), '', 'remote composer starts empty');
    assert.deepEqual(await captureEditor(page), localEditor);
    assert.equal(await page.getByText(/同一 UID.*不是安全沙箱/).count(), 0, 'safety explanation is inside the runtime menu');
    assert.equal(cloud.filter(({ path }) => path === '/api/cloud/status').length, 0, 'device menu and preview do not probe SSH');
    await branchTrigger.click();
    assert.deepEqual(await inspectPane(branchMenu, 'remote-branches'), frame);
    assert.match(await branchMenu.getByRole('menuitemradio').first().innerText(), /^main/);
    await branchMenu.getByRole('menuitem', { name: '加载更多' }).click();
    await branchMenu.getByRole('menuitemradio', { name: retiredBranch }).waitFor();
    await branchSearch.fill('feature');
    await branchMenu.getByRole('menuitemradio', { name: 'feature/one' }).click();
    await branchTrigger.filter({ hasText: 'feature/one' }).waitFor();
    assert.deepEqual(cloud.filter(({path}) => path.endsWith('/branches')).map(({query,page}) => [query,page]), [[null,null],[null,'2'],['feature','1']]);
    await backLocal();
    const draft = '!do-not-run-this-local-draft';
    await localInput.fill(draft);
    await selectServer(localTrigger, primary);
    await repoOption(repo).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await projectTrigger.evaluate(el => el === document.activeElement), true);
    assert.equal(await localInput.inputValue(), draft);
    await chooseGithub();
    await branchTrigger.filter({ hasText: 'feature/one' }).waitFor();
    assert.equal(await remoteInput.inputValue(), draft, 'switching to remote preserves the shared local draft');
    const remoteModel = page.locator(".composer-remote-preview .model-selector > button");
    await remoteModel.filter({ hasText: "Pi Model" }).click({ timeout: 3000 });
    await page.getByRole("option", { name: /Alternate Model/ }).click();
    assert.match(await remoteModel.innerText(), /Alternate Model/);
    assert.equal(await send.isDisabled(), true);
    await remoteInput.fill("A remote-only draft");
    await remoteInput.press("Enter");
    await remoteInput.press("Control+Enter");
    await send.evaluate((button) => button.click());
    const previewDraft = await remoteInput.inputValue();
    assert.equal(previewDraft.trim(), 'A remote-only draft');
    assert.deepEqual(submissions, [], "no dispatch without explicitly selecting Debian");
    assert.deepEqual(local, [], "no local dispatch from the remote editor");

    await page.screenshot({ path: `${output}/remote-${suffix}` });
    await projectTrigger.click();
    await repoSearch.fill('octocat');
    await repoOption(secondRepo).click();
    await projectTrigger.filter({ hasText: secondRepo }).waitFor();
    await branchTrigger.filter({ hasText: 'trunk' }).waitFor();
    assert.match(await remoteModel.innerText(), /Alternate Model/);
    assert.equal(await remoteInput.inputValue(), previewDraft);
    const runtimeTrigger = page.getByRole("button", { name: /^环境:/ });
    await runtimeTrigger.click();
    const environments = page.getByRole("menu", { name: "环境" });
    await environments.getByText(/同一 UID.*不是安全沙箱/).waitFor();
    const canRun = width === 1280 && theme === "light";
    await environments.getByText(canRun ? "任务服务在线 · VPN 已验证" : width === 1280 ? "SSH 已连通，但任务服务不可用。"
      : theme === "light" ? "暂未取得服务器状态。" : /尚未检测 SSH.*PI_WEB_CLOUD_CONTROLLER/).waitFor();
    const debian = environments.getByRole("menuitemradio", { name: /^Debian/ });
    assert.equal(await debian.isDisabled(), !canRun);
    assert.equal(await environments.getByRole("menuitemradio", { name: /^Docker/ }).isDisabled(), true);
    await page.screenshot({ path: `${output}/environments-${suffix}` });
    if (canRun) {
      await debian.click();
      await page.getByRole("button", { name: "环境: Debian" }).waitFor();
    } else await page.keyboard.press("Escape");
    assert.equal(cloud.at(-1).id, primary.id);

    const beforeDeviceSwitch = cloud.length;
    await selectServer(remoteTrigger, secondary);
    await secondTrigger.waitFor();
    assert.equal(cloud.length, beforeDeviceSwitch, 'same repo and branch are reused from cache across servers');
    assert.equal(await localInput.count(), 0);
    assert.equal(await send.isDisabled(), true);
    await branchTrigger.filter({ hasText: 'trunk' }).waitFor();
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
    assert.equal(await localInput.count(), 0, "disabling a selected server never mounts the local composer");
    assert.ok(cloud.every(({ method, marker }) => method === "GET" && marker === "status"));
    assert.deepEqual(await page.evaluate(() => window.cloudCacheModes), cloud.map(() => "no-store"));
    assert.deepEqual(local, []);

    await secondTrigger.click();
    assert.equal(await serverOption(secondary).count(), 0);
    await localTab.click();
    await localInput.waitFor();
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
      await serverOption(primary).waitFor();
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
      assert.deepEqual(await inspectPane(branchMenu, 'worktrees'), gitFrame);
      await addTree.click();
      const combo = page.getByRole('combobox', { name: /分支/ });
      await combo.waitFor();
      await localTrigger.click();
      await serverOption(primary).waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await combo.count(), 0);
      await branchTrigger.click();
      await worktreeAction.click();
      await addTree.click();
      assert.deepEqual(await inspectPane(branchMenu, 'new-tree'), gitFrame);
      await combo.press('ArrowDown');
      await combo.press('Escape');
      await combo.press('Escape');
      await addTree.click();
      await page.getByRole('menu', { name: '新建工作树' }).locator('.sidebar-project-context-menu-back').click();
      await addTree.click();
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await addTree.click();
      await combo.fill('fixture');
      assert.deepEqual(await inspectPane(branchMenu, 'filtered'), gitFrame);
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
    const editBinding = async (action, name) => {
      await projectTrigger.click();
      await projectMenu.getByRole('menuitem', { name: action }).click();
      await repoOption(name).click();
      await projectMenu.waitFor({ state: 'hidden' });
    };
    const repoRequestsBeforeBinding = searchRequests();
    await editBinding('绑定 GitHub 仓库', secondRepo);
    await selectServer(localTrigger, primary);
    await projectTrigger.filter({ hasText: secondRepo }).waitFor();
    await backLocal();
    await editBinding('更换绑定仓库', repo);
    await selectServer(localTrigger, primary);
    await projectTrigger.filter({ hasText: repo }).waitFor();
    await branchTrigger.click();
    await branchMenu.getByRole('menuitem', { name: '加载更多' }).click();
    await branchMenu.getByRole('menuitemradio', { name: retiredBranch }).click();
    await branchTrigger.filter({ hasText: retiredBranch }).waitFor();
    await backLocal();
    assert.equal(searchRequests(), repoRequestsBeforeBinding, 'binding and switching use recent/cached repos');
    includeRetiredBranch = false;
    const beforeReload = cloud.length;
    await page.reload();
    await page.evaluate((theme) => document.documentElement.classList.toggle('dark', theme === 'dark'), theme);
    await selectServer(localTrigger, primary);
    await projectTrigger.filter({ hasText: repo }).waitFor();
    await branchTrigger.filter({ hasText: 'main' }).waitFor();
    assert.deepEqual(cloud.slice(beforeReload).filter(({ path }) => path.endsWith('/branches')).map(({ query }) => query), [null, retiredBranch], 'persisted branch is validated; a deleted branch falls back to default');
    assert.equal(searchRequests(), repoRequestsBeforeBinding, 'bound repository survives reload without a GitHub search');
    await branchTrigger.click();
    await branchMenu.getByRole('menuitemradio', { name: 'feature/one', exact: true }).click();
    await backLocal();
    await projectTrigger.click();
    await projectMenu.getByRole('menuitem', { name: '解除绑定' }).click();
    await page.keyboard.press('Escape');
    await selectServer(localTrigger, primary);
    await repoOption(repo).waitFor();
    assert.equal(await remoteTrigger.count(), 0, 'unbinding no longer switches automatically');
    await page.keyboard.press('Escape');

    allHealthy = true;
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
    await remoteModel.filter({ hasText: 'Pi Model' }).click();
    await page.getByRole("option", { name: /Alternate Model/ }).click();
    await runtimeTrigger.click();
    await debian.click();
    await send.waitFor();
    assert.equal(await send.isDisabled(), true, 'even with Debian selected, a shared local shell draft cannot run remotely');
    await remoteInput.press('Control+Enter');
    assert.deepEqual(submissions, []);
    await remoteInput.fill('/swa');
    await page.getByRole('button', { name: /启动云端协作/ }).waitFor();
    await remoteInput.press('Tab');
    assert.equal(await remoteInput.inputValue(), '/swarm ');
    for (const invalid of ['/swarm ', '/swarm board', `/swarm ${'a'.repeat(8001)}`]) {
      await remoteInput.fill(invalid);
      assert.equal(await send.isDisabled(), true);
      await remoteInput.press('Control+Enter');
      assert.equal(await remoteInput.inputValue(), invalid, 'an invalid cloud swarm submission leaves the draft intact');
    }
    assert.deepEqual(submissions, [], 'no remote task is started for an invalid swarm command');
    await remoteInput.fill(firstSwarmPrompt);
    assert.equal(await projectTrigger.getAttribute('title'), repo, 'the full repository identity is available even on a narrow chip');
    assert.equal(await projectTrigger.innerText(), width === 320 ? repo.split('/')[1] : repo);
    assert.equal(await branchTrigger.getAttribute('title'), 'feature/one');
    await page.screenshot({ path: `${output}/ready-${suffix}` });

    await remoteInput.evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true, ctrlKey: true })));
    assert.deepEqual(submissions, [], "IME confirmation must not send");
    await send.click();
    await page.getByRole("alert").filter({ hasText: "无法确认远程消息" }).waitFor();
    const retry = page.getByRole("button", { name: "重试发送", exact: true });
    assert.equal(await remoteInput.inputValue(), firstSwarmPrompt);
    await retry.click();
    await page.getByRole("alert").filter({ hasText: /Fixture: model unavailable/ }).getByText(/任务 ID：0123456789abcdef/).waitFor();
    assert.equal(await remoteInput.inputValue(), firstSwarmPrompt);
    await pasted.nth(1).waitFor();
    await page.screenshot({ path: `${output}/retry-${suffix}` });

    let releaseSubmit;
    holdSubmit = new Promise((resolve) => { releaseSubmit = resolve; });
    const openSession = page.waitForRequest((req) => new URL(req.url()).pathname === `/api/sessions/${remoteSession.sessionId}`);
    try {
      await retry.evaluate((button) => { button.click(); button.click(); });
      await page.getByText("正在启动远程会话…").waitFor();
      assert.equal(await retry.isDisabled(), true);
      assert.equal(await remoteTrigger.isDisabled(), true);
      assert.ok(await remoteInput.isDisabled(), 'an in-flight remote send locks the editor');
    } finally { releaseSubmit(); }
    await openSession;
    await page.waitForFunction((id) => document.querySelector("#fixture-session").textContent === id, remoteSession.sessionId);
    await page.getByText(/\/swarm Implement the fixture feature/).waitFor();
    assert.equal(await page.getByText(/\/swarm Implement the fixture feature/).count(), 1);
    assert.match(submissions[0].requestId, /^[\da-f-]{36}$/i);
    const expected = { serverId: primary.id, repo, base: 'feature/one', runtime: 'debian', provider: 'fixture', modelId: 'alternate', message: firstSwarmPrompt,
      images: Array(2).fill({ type: 'image', mimeType: 'image/png', data: png }), requestId: submissions[0].requestId };
    assert.deepEqual(submissions, [expected, expected, expected], "retries keep the request ID; double click sends at most once");
    assert.deepEqual(cloud.filter(({ path }) => path === "/api/cloud/sessions").map(({ method, marker }) => [method, marker]), Array(3).fill(["POST", "status"]));
    assert.deepEqual(local, [], "opening the resulting session must not send the message again locally");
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
  console.log(`PASS: location/project/branch menus, local worktrees, GitHub search/cache/bindings, stale status and refs, shared draft/images, local-file isolation, editor parity, Debian-only idempotent sends, cloud swarm prompts, board and read-only member navigation (4 view/theme pairs). Screenshots: ${output}`);
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
