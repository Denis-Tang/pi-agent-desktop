import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { build } from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createJiti } from "jiti";

const { applySessionUiStateRequest, emptySessionUiState } = createJiti(import.meta.url)("../lib/session-ui-state-shared.ts");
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
const session = { id: "fixture-local", path: "D:/fixture/one.jsonl", cwd: root, projectKey: "fixture/local",
  firstMessage: "A local task", messageCount: 1, created: now, modified: now };
const servers = [
  { id: "usb-fixture", name: "Development device", transport: "usb", sshHost: "usb-fixture", enabled: true },
  { id: "ssh-fixture", name: "Development server", sshHost: "ssh-fixture", enabled: true },
  { id: "disabled", name: "Disabled device", sshHost: "disabled", enabled: false },
];
const browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined) });
try {
  for (const width of [1280, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 680 }, colorScheme: width === 320 ? "dark" : "light", hasTouch: width === 320 });
    page.setDefaultTimeout(8_000);
    let state = emptySessionUiState();
    const sessions = [session];
    const lookups = [], moves = [], localCwds = [], probes = [], errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem("pi-locale", "en"));
    await page.route("**/*", async (route) => {
      const request = route.request();
      const { origin, pathname, searchParams } = new URL(request.url());
      if (origin !== base) return route.abort();
      if (!pathname.startsWith("/api/")) return route.continue();
      switch (pathname) {
        case "/api/sessions": return route.fulfill({ json: { sessions, sessionListVersion: 0, chatWorkspaceCwd: "D:/fixture/chats" } });
        case "/api/sessions/ui-state": {
          if (request.method() === "POST") {
            const update = request.postDataJSON();
            moves.push(update);
            state = applySessionUiStateRequest(state, update, Date.now()).state;
          }
          return route.fulfill({ json: { state } });
        }
        case "/api/home": return route.fulfill({ json: { home: "D:/fixture" } });
        case "/api/open-in-explorer": return route.fulfill({ json: { supported: true, reason: null, platform: "windows" } });
        case "/api/worktrees":
        case "/api/cwd/validate": {
          localCwds.push(searchParams.get("cwd") ?? request.postDataJSON()?.cwd);
          return route.fulfill({ json: { projectRoot: root, projectKey: session.projectKey, worktrees: [] } });
        }
        case "/api/cloud/servers": return route.fulfill({ json: { servers, revision: "fixture" } });
        case "/api/cloud/repos": {
          lookups.push(searchParams.get("q"));
          return route.fulfill({ json: { repos: ["example/firmware"] } });
        }
        case "/api/cloud/worker": {
          const { action, serverId } = request.postDataJSON();
          assert.equal(action, "probe");
          probes.push(serverId);
          return route.fulfill({ json: { installed: true, version: "0.6.0", github: true, authorized: true, models: ["fixture/faux"] } });
        }
        default: return route.fulfill({ status: 404, json: {} });
      }
    });
    await page.goto(base);
    const treeRow = (name) => page.locator(".sidebar-project-tree-row").filter({ has: page.getByRole("treeitem", { name }) });
    const local = treeRow(/local-project/);
    await local.hover();
    await local.locator(".sidebar-project-tree-more").click();
    const menu = page.locator(".sidebar-project-context-menu");
    await menu.waitFor();
    const localActions = await menu.getByRole("menuitem").allTextContents();
    assert.equal(localActions.length, 7, JSON.stringify(localActions));
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    await local.hover();
    await local.locator(".sidebar-project-tree-action").first().click();
    assert.equal(await page.locator("#local").textContent(), root);

    const add = page.getByRole("button", { name: "Add project", exact: true }).first();
    await page.locator(".sidebar-project-tree-header").filter({ has: add }).hover();
    await add.click();
    const addMenu = page.getByRole("menu", { name: "Add project" });
    await addMenu.getByRole("menuitem", { name: "Open local folder" }).waitFor();
    const bounds = await addMenu.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
    await addMenu.getByRole("menuitem", { name: "New remote project" }).click();
    const dialog = page.getByRole("dialog");
    const device = dialog.getByRole("combobox", { name: "Work location" });
    await device.click();
    await page.getByRole("option", { name: "Development device · USB" }).waitFor();
    await page.getByRole("option", { name: "Development server · SSH" }).waitFor();
    assert.equal(await page.getByRole("option", { name: /Disabled/ }).count(), 0);
    await page.keyboard.press("Escape");
    await dialog.waitFor(); // Escape closes only the open select.
    await device.click();
    await page.getByRole("option", { name: "Development device · USB" }).click();
    await dialog.getByRole("textbox", { name: "Project name" }).fill("Firmware tests");
    await dialog.getByRole("button", { name: "Continue" }).click();
    assert.deepEqual(lookups, [], "project name never triggers a GitHub lookup");
    await dialog.getByRole("searchbox").fill("firmware");
    await dialog.getByRole("menuitemradio", { name: "example/firmware" }).click();
    await dialog.getByRole("button", { name: "Use this repository" }).click();
    await dialog.waitFor({ state: "detached" });
    const remote = treeRow(/Firmware tests/);
    await remote.waitFor();
    assert.equal(await remote.locator(".sidebar-project-tree-more").count(), 0);
    const target = () => page.locator("#target").textContent().then(JSON.parse);
    assert.deepEqual(await target(), { server: servers[0], repo: "example/firmware", branch: "" });
    await page.locator(".composer-remote-preview").waitFor();
    await page.locator(".composer-remote-model").filter({ hasText: "fixture/faux" }).waitFor();

    // The row's + goes directly to a preselected draft, including after reload.
    const from = await local.boundingBox(), to = await remote.boundingBox();
    const start = { x: from.x + 55, y: from.y + from.height / 2 }, end = { x: to.x + 55, y: to.y + 2 };
    let hold, drop;
    if (width === 320) {
      const cdp = await page.context().newCDPSession(page);
      hold = () => cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] });
      drop = async () => {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [end] });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      };
    } else {
      hold = async () => { await page.mouse.move(start.x, start.y); await page.mouse.down(); };
      drop = async () => { await page.mouse.move(end.x, end.y); await page.mouse.up(); };
    }
    await hold();
    await local.and(page.locator("[data-project-dragging]")).waitFor();
    await drop();
    await page.waitForFunction(() => document.querySelector(".sidebar-project-tree-name")?.textContent?.trim() === "local-project");
    assert.equal(moves.at(-1)?.action, "move-project");
    // The next Worker session joins the saved row instead of creating another
    // project when the catalogue first learns its bookkeeping cwd.
    sessions.push({ ...session, id: "fixture-remote", source: "worker", projectKey: undefined,
      cwd: "/fixture/pi-web/cloud/worker/repos/example/firmware", firstMessage: "A remote task",
      worker: { serverId: servers[0].id, serverName: servers[0].name, repo: "Example/Firmware", state: "completed" } });
    await page.reload();
    await page.locator(".sidebar-project-tree-group").filter({ has: remote }).getByText("A remote task", { exact: true }).waitFor();
    assert.equal(await remote.count(), 1);
    await remote.hover();
    await remote.locator(".sidebar-project-tree-action").click();
    assert.equal(await dialog.count(), 0);
    assert.equal((await target()).repo, "example/firmware");
    assert.equal((await page.locator(".sidebar-project-tree-name").first().textContent()).trim(), "local-project");

    // Input-menu request path and repository-less project; neither uses a local cwd.
    await page.locator("#request").evaluate((button) => button.click());
    await dialog.getByRole("textbox", { name: "Project name" }).fill("USB scratch space");
    await dialog.getByRole("button", { name: "Continue" }).click();
    await dialog.getByRole("button", { name: "Skip GitHub" }).click();
    assert.match((await target()).repo, /^pi-workspace\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    await treeRow(/USB scratch space/).waitFor();
    assert.ok(probes.every((id) => id === servers[0].id));
    assert.ok(localCwds.every((cwd) => cwd === root));
    assert.deepEqual(lookups, ["firmware"]);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("PASS: remote projects at 1280px and 320px; local actions, device/repo selection, draft, reload and saved mixed order");
} finally {
  await browser.close();
  server.close();
}
