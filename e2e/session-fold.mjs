import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { build } from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";

const output = "test-results/session-fold";
await mkdir(output, { recursive: true });
const bundle = await build({ entryPoints: ["e2e/work-location.fixture.tsx"], bundle: true, platform: "browser",
  format: "iife", write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".woff2": "dataurl", ".ttf": "dataurl" }, logLevel: "warning" });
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

const projectNames = ["acme-web", "other", "small"];
const projectRoots = projectNames.map((name) => `D:/fixture/${name}`);
const makeSession = (project, id, name, order, relation) => ({
  id, name, cwd: projectRoots[project], projectRoot: projectRoots[project], path: `D:/fixture/${id}.jsonl`,
  workspaceKind: "project", created: "2026-01-01T00:00:00.000Z", modified: new Date(Date.UTC(2026, 0, 2, 0, -order)).toISOString(),
  firstMessage: "", messageCount: 2, relation,
});
const a = Array.from({ length: 12 }, (_, i) => makeSession(0, `a${i + 1}`, `检索 · 会话 ${String(i + 1).padStart(2, "0")}`, i));
const b = Array.from({ length: 7 }, (_, i) => makeSession(1, `b${i + 1}`, `工具会话 ${i + 1}`, i));
const c = Array.from({ length: 5 }, (_, i) => makeSession(2, `c${i + 1}`, `短列表会话 ${i + 1}`, i));
const child = (id, name, parentSessionId) => makeSession(0, id, name, 4, {
  kind: "subagent", parentSessionId, profile: "fixture", description: name, status: "completed",
});
const firstChild = child("first-child", "检索 · 会话 01 的子会话", a[0].id);
const lateChild = child("late-child", "检索 · 会话 11 的子会话", a[10].id);
const grandchild = child("grandchild", "检索 · 孙会话", lateChild.id);
const archived = makeSession(0, "archived", "检索 · 归档会话", 13);
const sessions = [...a, ...b, ...c, firstChild, lateChild, grandchild, archived];
const state = { version: 1, revision: 1, projects: {}, sessions: { [a[11].id]: { pinnedAt: 1 }, [archived.id]: { archivedAt: 1 } } };
const defaultA = [a[11], ...a.slice(0, 4)].map(({ name }) => name);
const allA = [a[11], ...a.slice(0, 11)].map(({ name }) => name);
const names = (items) => items.map(({ name }) => name);

let browser;
try {
  browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined) });
  for (const theme of ["light", "dark"]) for (const width of [1280, 320]) {
    const mobile = width === 320;
    const page = await browser.newPage({ viewport: { width, height: mobile ? 720 : 980 }, colorScheme: theme, hasTouch: mobile, isMobile: mobile, reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    const errors = [];
    const writes = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const req = route.request();
      if (!req.url().startsWith(`${base}/`)) return route.abort();
      const { pathname, searchParams } = new URL(req.url());
      if (!pathname.startsWith("/api/")) return route.continue();
      // The reused ChatWindow mounts on selection and negotiates a stream lease.
      if (/^\/api\/agent\/[^/]+\/lease$/.test(pathname)) return route.fulfill({ status: 403, json: {} });
      if (req.method() !== "GET") { writes.push(pathname); return route.fulfill({ status: 403, json: {} }); }
      if (pathname === "/api/sessions") return route.fulfill({ json: { sessions, sessionListVersion: 1 } });
      if (pathname === "/api/sessions/ui-state") return route.fulfill({ json: { state } });
      if (pathname === "/api/sessions/search") return route.fulfill({ json: { results: searchParams.get("q") === "全文命中" ? [
        { session: grandchild, entryId: "fixture-entry", blockIndex: 0, before: "", match: "全文命中", after: "" },
      ] : [] } });
      if (pathname.startsWith("/api/sessions/")) return route.fulfill({ json: { context: { messages: [], entryIds: [] }, tree: [], leafId: null } });
      if (pathname.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: "event: close\ndata: {}\n\n" });
      return route.fulfill({ json: {} });
    });
    await page.addInitScript(({ theme, primary }) => {
      localStorage.setItem("pi-locale", "zh-CN");
      localStorage.setItem("pi-theme", theme);
      // Previous versions persisted how many pages were requested, not an all-open choice.
      if (!localStorage.getItem("fixture-seeded")) {
        localStorage.setItem("pi-web:expanded-projects", JSON.stringify({ [primary]: 1 }));
        localStorage.setItem("fixture-seeded", "1");
      }
    }, { theme, primary: projectRoots[0] });
    const sidebar = page.locator("aside.app-sidebar");
    const openSidebar = async () => {
      await sidebar.evaluate((el, { w, theme }) => {
        document.documentElement.classList.toggle("dark", theme === "dark");
        el.hidden = false;
        el.style.cssText = `position:fixed;inset:0 auto 0 0;width:${w}px;z-index:100`;
      }, { w: mobile ? 240 : 260, theme });
      await sidebar.locator(".session-item-pin").waitFor();
    };
    await page.goto(base);
    await openSidebar();
    const [groupA, groupB, groupC] = projectNames.map((name) => sidebar.locator(".sidebar-project-tree-group")
      .filter({ has: page.locator(".sidebar-project-tree-name").getByText(name, { exact: true }) }));
    const roots = (group) => group.locator('[data-session-depth="0"] > div > .session-item > .session-item-title');
    const title = (group, session) => group.locator(".session-item-title").getByText(session.name, { exact: true });
    const toggle = (group) => group.locator(".sidebar-project-tree-show-more:not(.sidebar-chats-archived-toggle)");
    const assertToggle = async (group, label, expanded) => {
      const control = toggle(group);
      assert.equal((await control.textContent()).trim(), label);
      assert.equal(await control.getAttribute("aria-expanded"), String(expanded));
      assert.equal(await control.locator("svg").getAttribute("data-mark"), expanded ? "up" : "down");
    };
    const shot = async (name, target) => {
      await target.scrollIntoViewIfNeeded();
      const rect = await target.boundingBox(), bounds = await sidebar.boundingBox();
      assert.ok(rect.x >= bounds.x && rect.x + rect.width <= bounds.x + bounds.width + 1 && rect.y >= 0 && rect.y + rect.height <= bounds.height + 1);
      assert.equal(await target.evaluate((el) => el.scrollWidth > el.clientWidth), false);
      await sidebar.screenshot({ path: `${output}/${name}-${theme}-${width}.png` });
    };

    assert.deepEqual(await roots(groupA).allTextContents(), defaultA);
    assert.deepEqual(await roots(groupB).allTextContents(), names(b.slice(0, 5)));
    assert.deepEqual(await roots(groupC).allTextContents(), names(c));
    assert.equal(await toggle(groupC).count(), 0);
    assert.equal(await title(groupA, firstChild).count(), 0);
    await assertToggle(groupA, "显示更多会话 · 7", false);
    await shot("default", toggle(groupA));
    const activate = (control) => mobile ? control.tap() : control.press("Enter");
    await activate(toggle(groupA));
    await assertToggle(groupA, "收起会话", true);
    assert.deepEqual(await roots(groupA).allTextContents(), allA);
    assert.deepEqual(await roots(groupB).allTextContents(), names(b.slice(0, 5)));
    assert.equal(await title(groupA, lateChild).count(), 0, "expanding roots does not unfold subtrees");
    if (!mobile) assert.equal(await toggle(groupA).evaluate((el) => el === document.activeElement), true);
    await shot("expanded", toggle(groupA));
    await activate(toggle(groupB));
    await page.reload();
    await openSidebar();
    assert.deepEqual(await roots(groupA).allTextContents(), allA);
    assert.deepEqual(await roots(groupB).allTextContents(), names(b));
    await activate(toggle(groupA));
    assert.deepEqual(await roots(groupA).allTextContents(), defaultA);
    assert.deepEqual(await roots(groupB).allTextContents(), names(b), "collapse only changes the chosen project");
    await assertToggle(groupA, "显示更多会话 · 7", false);
    await shot("collapsed", toggle(groupA));

    const search = sidebar.getByRole("searchbox");
    await search.fill("检索");
    await title(groupA, grandchild).waitFor();
    assert.deepEqual(await roots(groupA).allTextContents(), [...allA, archived.name]);
    assert.equal(await title(groupA, firstChild).count(), 1);
    assert.equal(await toggle(groupA).count(), 0);
    await shot("search", title(groupA, grandchild));
    await search.press("Escape");
    assert.deepEqual(await roots(groupA).allTextContents(), defaultA);
    assert.deepEqual(await roots(groupB).allTextContents(), names(b));
    assert.equal(await title(groupA, firstChild).count(), 0, "search does not write subtree expansion");

    await search.fill("全文命中");
    await search.press("Enter");
    await sidebar.getByRole("button", { name: /检索 · 孙会话/ }).click();
    await search.press("Escape"); // back to the title filter
    await search.press("Escape"); // clear the filter
    await title(groupA, grandchild).waitFor();
    assert.deepEqual(await roots(groupA).allTextContents(), [...defaultA, a[10].name]);
    assert.equal(await title(groupA, grandchild).locator("..").getAttribute("aria-selected"), "true");
    await assertToggle(groupA, "显示更多会话 · 6", false);
    await shot("current-child", toggle(groupA));
    await activate(toggle(groupA));
    await activate(toggle(groupA));
    assert.equal(await title(groupA, grandchild).count(), 1, "collapsing the list keeps the current subtree open");

    await search.fill("归档会话");
    await title(groupA, archived).click();
    await search.press("Escape");
    assert.equal(await title(groupA, archived).locator("..").getAttribute("aria-selected"), "true");
    assert.equal(await title(groupA, archived).count(), 1);
    await title(groupA, a[0]).click();
    assert.equal(await title(groupA, archived).count(), 0);
    assert.deepEqual(await roots(groupA).allTextContents(), defaultA);
    assert.deepEqual(writes, [], "folding and searching should not write to the server");
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("PASS: project root preview, independent expand/collapse, persistence, pinned order, selected descendants/archives, title and content search (4 viewport/theme pairs; 20 screenshots)");
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
