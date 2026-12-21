import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { build } from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";

const { outputFiles: [fixture] } = await build({ entryPoints: ["e2e/remote-workspaces.fixture.tsx"], bundle: true,
  platform: "browser", write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".woff2": "dataurl", ".ttf": "dataurl" }, logLevel: "warning" });
const styles = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"].map((file) => readFile(file, "utf8")))).join("\n");
const { css } = await postcss([tailwind({ optimize: false })]).process(styles.replace(/^@import "@xterm.*;$/m, ""), { from: "app/globals.css" });
const server = createServer((req, res) => {
  if (req.url === "/fixture.js") {
    res.setHeader("Content-Type", "application/javascript");
    return res.end(fixture.contents);
  }
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script src="/fixture.js"></script>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const root = "D:/fixture/local-project";
const now = new Date().toISOString();
const local = { id: "fixture-local", path: "D:/fixture/one.jsonl", cwd: root, projectKey: "fixture/local",
  firstMessage: "A local task", messageCount: 1, created: now, modified: now };
const legacy = { ...local, id: "legacy-cloud", cwd: "D:/fixture/cloud-workspaces/0123456789abcdef",
  projectKey: undefined, firstMessage: "A Debian cloud task" };
const worker = { ...local, id: "worker.6ba7b810-9dad-41d1-80b4-00c04fd430c8.00000000-0000-4000-8000-000000000001",
  cwd: "D:/fixture/pi-web/cloud/6ba7b810-9dad-41d1-80b4-00c04fd430c8/repos/example/firmware", projectKey: undefined,
  source: "worker", firstMessage: "A USB task", worker: { serverId: "usb-fixture", repo: "example/firmware" } };
const savedRemote = JSON.stringify([{ serverId: "usb-fixture", name: "Saved USB project", repo: "example/firmware" }]);
const remoteKey = "remote-workspace:usb-fixture/example/firmware";
const state = { version: 1, revision: 1, sessions: {}, projects: { [remoteKey]: { root: remoteKey, addedAt: 1 } } };

let browser;
try {
  browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined) });
  for (const width of [1280, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 680 }, colorScheme: width === 320 ? "dark" : "light", hasTouch: width === 320 });
    page.setDefaultTimeout(8000);
    const hiddenRequests = [], mutations = [], errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript((remote) => {
      localStorage.setItem("pi-locale", "en");
      if (!localStorage.getItem("fixture-seeded")) {
        localStorage.setItem("pi-web:remote-workspaces-v1", remote);
        localStorage.setItem("fixture-seeded", "1");
      }
    }, savedRemote);
    await page.route("**/*", (route) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      if (origin !== base) return route.abort();
      if (!pathname.startsWith("/api/")) return route.continue();
      if (/^\/api\/(cloud|relay|remote-access)(?:\/|$)/.test(pathname) || [worker.id, legacy.id].some((id) => pathname.includes(id))) {
        hiddenRequests.push(pathname);
        return route.fulfill({ status: 404, json: {} });
      }
      if (pathname === "/api/sessions") return route.fulfill({ json: { sessions: [local, legacy, worker], sessionListVersion: 0, chatWorkspaceCwd: "D:/fixture/chats" } });
      if (pathname === "/api/sessions/ui-state") {
        if (request.method() !== "GET") mutations.push(request.postDataJSON());
        return route.fulfill({ json: { state } });
      }
      if (pathname === "/api/sessions/search") return route.fulfill({ json: { results: [local, legacy, worker].map((session) => ({ session, entryId: "entry", before: "", match: "task", after: "" })) } });
      if (pathname === "/api/home") return route.fulfill({ json: { home: "D:/fixture" } });
      if (pathname === "/api/open-in-explorer") return route.fulfill({ json: { supported: true, reason: null, platform: "windows" } });
      if (pathname.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: "event: close\ndata: {}\n\n" });
      if (pathname === "/api/worktrees") return route.fulfill({ json: { projectRoot: root, projectKey: local.projectKey, worktrees: [] } });
      if (request.method() === "DELETE") mutations.push(pathname);
      return route.fulfill({ status: 404, json: {} });
    });
    await page.goto(base);
    const row = page.locator(".sidebar-project-tree-row").filter({ has: page.getByRole("treeitem", { name: /local-project/ }) });
    await row.waitFor();
    assert.deepEqual((await page.locator(".sidebar-project-tree-name").allTextContents()).map((name) => name.trim()), ["local-project"]);
    await row.hover();
    await row.locator(".sidebar-project-tree-more").click();
    const menu = page.locator(".sidebar-project-context-menu");
    await menu.waitFor();
    assert.equal((await menu.getByRole("menuitem").allTextContents()).length, 7);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    await row.hover();
    await row.locator(".sidebar-project-tree-action").first().click();
    assert.equal(await page.locator("#local").textContent(), root);
    const add = page.getByRole("button", { name: "Add project", exact: true }).first();
    await page.locator(".sidebar-project-tree-header").filter({ has: add }).hover();
    await add.click();
    const picker = page.locator(".project-picker-modal-overlay");
    await picker.waitFor();
    assert.equal(await page.getByRole("menu", { name: "Add project" }).count(), 0);
    await picker.click({ position: { x: 2, y: 2 } });
    await picker.waitFor({ state: "detached" });
    await page.locator("#request").evaluate((button) => button.click());
    assert.equal(await page.locator("[aria-modal='true']").count(), 0);
    await page.locator("#settings").evaluate((button) => button.click());
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.waitFor();
    assert.equal((await settings.locator('.settings-section-tab[aria-current="page"] .settings-section-tab-label').textContent()).trim(), "General");
    assert.equal(await settings.locator(".settings-section-tab-label", { hasText: "Development servers" }).count(), 0);
    assert.doesNotMatch(await settings.innerText(), /Remote relay|Remote access/i);
    await page.reload();
    await row.waitFor();
    assert.equal(await page.locator(".sidebar-project-tree-group").count(), 1);
    const search = page.getByRole("searchbox").first();
    await search.fill("task");
    await search.press("Enter");
    await page.getByRole("button", { name: /^A local task/ }).waitFor();
    assert.equal(await page.getByRole("button", { name: /^A (USB|Debian cloud) task/ }).count(), 0);
    assert.equal(await page.evaluate(() => localStorage.getItem("pi-web:remote-workspaces-v1")), savedRemote);
    assert.deepEqual(hiddenRequests, []);
    assert.deepEqual(mutations, []);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("PASS: local sidebar at 1280px and 320px; older remote projects and sessions hidden, storage intact, no remote requests");
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
