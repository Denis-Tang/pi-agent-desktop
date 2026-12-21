import assert from "node:assert/strict";
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";

const bundle = await build({ entryPoints: ["e2e/work-location.fixture.tsx"], bundle: true, platform: "browser",
  format: "iife", write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".woff2": "dataurl", ".ttf": "dataurl" }, logLevel: "warning" });
const rawCss = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"].map((file) => readFile(file, "utf8")))).join("\n");
const { css } = await postcss([tailwind({ optimize: false })]).process(rawCss.replace(/^@import "@xterm.*;$/m, ""), { from: "app/globals.css" });
const server = createServer((req, res) => {
  if (req.url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(css); }
  else if (req.url === "/fixture.js") { res.setHeader("Content-Type", "application/javascript"); res.end(bundle.outputFiles[0].contents); }
  else { res.setHeader("Content-Type", "text/html"); res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/fixture.js"></script>'); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const root = "D:/fixture/acme-web";
const branchFixture = { projectRoot: root, projectKey: root, isGit: true, isTopLevel: true, branches: ["main", "fixture-branch"], remoteBranches: [], worktrees: [{ path: root, branch: "main", isMain: true }] };

let browser;
try {
  browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined) });
  for (const theme of ["light", "dark"]) for (const width of [1280, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 720 }, colorScheme: theme, hasTouch: width === 320, isMobile: width === 320, reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    const remoteRequests = [], errors = [], switched = [], created = [];
    let worktrees = branchFixture.worktrees;
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript((theme) => {
      localStorage.setItem("pi-locale", "zh-CN");
      localStorage.setItem("pi-theme", theme);
    }, theme);
    await page.route("**/*", async (route) => {
      const req = route.request();
      const { origin, pathname, searchParams } = new URL(req.url());
      if (origin !== base) return route.abort();
      if (!pathname.startsWith("/api/")) return route.continue();
      if (/^\/api\/(cloud|relay|remote-access)(?:\/|$)/.test(pathname)) {
        remoteRequests.push(pathname);
        return route.fulfill({ status: 404, json: {} });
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
          const tree = { path: `D:/fixture/acme-web-worktrees/${submission.branch}`, branch: submission.branch, isMain: false };
          worktrees = [...worktrees, tree];
          return route.fulfill({ json: tree });
        }
        return route.fulfill({ json: { ...branchFixture, worktrees, currentWorktreePath: searchParams.get("cwd") } });
      }
      if (pathname === "/api/models") return route.fulfill({ json: { modelList: [{ id: "fixture", name: "Pi Model", provider: "fixture" }], defaultModel: { provider: "fixture", modelId: "fixture" } } });
      if (pathname === "/api/sessions/fixture-session") return route.fulfill({ json: { context: { messages: [], entryIds: [] }, tree: [], leafId: null } });
      if (pathname.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: "event: close\ndata: {}\n\n" });
      if (req.method() !== "GET") return route.fulfill({ status: 403, json: {} });
      return route.fulfill({ json: { sessions: [], ids: [] } });
    });
    await page.goto(base);
    await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
    const bar = page.locator(".composer-location-bar");
    const input = page.locator(".chat-input-textarea:visible");
    const projectTrigger = bar.getByRole("button", { name: /^项目: / });
    const branchTrigger = bar.getByRole("button", { name: /^分支: / });
    const projectMenu = page.getByRole("menu", { name: "项目", exact: true });
    const branchMenu = page.getByRole("menu", { name: "分支", exact: true });
    const branchPanel = page.getByRole("menu", { name: "切换分支", exact: true });
    const worktreesMenu = page.getByRole("menu", { name: "切换工作树", exact: true });
    const worktreeAction = branchMenu.getByRole("menuitem", { name: /^工作树/ });
    const assertFits = async (menu) => {
      const rect = await menu.boundingBox();
      assert.ok(rect && rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= width + 1, JSON.stringify(rect));
    };

    await input.fill("Local draft");
    await bar.waitFor();
    assert.equal(await bar.getByRole("button").count(), 2);
    assert.equal(await bar.getByRole("button", { name: /^工作位置/ }).count(), 0);
    await projectTrigger.press("ArrowDown");
    await projectMenu.getByRole("menuitemradio", { name: "other" }).waitFor();
    await assertFits(projectMenu);
    assert.doesNotMatch(await projectMenu.innerText(), /GitHub|远端|USB/);
    await projectMenu.getByRole("menuitem", { name: "打开本地文件夹" }).click();
    assert.equal(await page.locator("#fixture-settings").textContent(), "select-project");
    assert.equal(await input.inputValue(), "Local draft");
    await projectTrigger.click();
    await projectMenu.getByRole("menuitemradio", { name: "other", exact: true }).click();
    await projectTrigger.filter({ hasText: "other" }).click();
    await projectMenu.getByRole("menuitemradio", { name: "acme-web", exact: true }).click();
    await branchTrigger.click();
    await branchPanel.getByRole("menuitem", { name: "fixture-branch" }).waitFor();
    await assertFits(branchMenu);
    await branchPanel.getByRole("menuitem", { name: /从远端拉取/ }).click();
    await branchPanel.getByText("origin/example").waitFor();
    await worktreeAction.click();
    await worktreesMenu.locator(".sidebar-project-context-menu-back").press("ArrowLeft");
    await branchPanel.waitFor();
    await branchPanel.getByRole("menuitem", { name: "fixture-branch", exact: true }).click();
    await branchTrigger.filter({ hasText: "fixture-branch" }).click();
    await branchPanel.getByRole("menuitem", { name: "main", exact: true }).click();
    assert.deepEqual(switched, ["fixture-branch", "main"]);
    await branchTrigger.filter({ hasText: "main" }).click();
    await worktreeAction.click();
    await worktreesMenu.getByRole("menuitem", { name: /新建工作树/ }).click();
    const combo = page.getByRole("combobox", { name: /分支/ });
    await combo.fill("fixture");
    await page.getByRole("option", { name: "fixture-branch" }).click();
    await page.getByRole("button", { name: "创建", exact: true }).click();
    await branchTrigger.filter({ hasText: "fixture-branch" }).waitFor();
    assert.deepEqual(created, [{ cwd: root, branch: "fixture-branch" }]);
    await projectTrigger.click();
    await projectMenu.getByRole("menuitemradio", { name: "不选项目" }).click();
    await projectTrigger.filter({ hasText: "不选项目" }).waitFor();
    assert.equal(await branchTrigger.count(), 0);
    await page.locator("#fixture-existing").evaluate((button) => button.click());
    await bar.waitFor({ state: "hidden" });
    assert.deepEqual(remoteRequests, []);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("PASS: stable local composer without remote requests, project/branch/worktree controls at 1280px and 320px in both themes");
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
