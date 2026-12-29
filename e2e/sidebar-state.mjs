// The sidebar's unread marks, search, project names and quick filters against a real server:
// what is read in one window stays read in every other one, whatever that one had cached.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createE2EServerEnv } from "../scripts/e2e-server-env.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const mode = process.env.E2E_SERVER_MODE || "dev";
assert.ok(mode === "dev" || mode === "start", "E2E_SERVER_MODE must be dev or start");
assert.ok(mode !== "dev" || !existsSync(join(root, ".next/dev/lock")), "Use a checkout without an active dev server");
const artifacts = join(root, "test-results/sidebar-state");
mkdirSync(artifacts, { recursive: true });
const agentDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-sidebar-state-")));
const sessionDir = join(agentDir, "sessions", "e2e");
mkdirSync(sessionDir, { recursive: true });
const project = join(agentDir, "alpha");
mkdirSync(project);
const store = join(project, ".tasks.git");
const checkout = join(project, ".worktrees", "second");
const git = (...args) => execFileSync("git", args, { windowsHide: true, stdio: "pipe" });
git("init", "--bare", store);
git("-C", store, "worktree", "add", "--orphan", "-b", "task/second", checkout);
git("-C", checkout, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "--no-gpg-sign", "-m", "initial");
const OPEN = "1a2b3c4d-0000-4000-8000-000000000001";
const OTHER = "5e6f7a8b-0000-4000-8000-000000000012";
for (const [id, text] of [[OPEN, "Open question"], [OTHER, "Second question"]]) {
  const timestamp = new Date().toISOString();
  writeFileSync(join(sessionDir, `2026-08-23T00-00-00-000Z_${id}.jsonl`), [
    { type: "session", version: 3, id, timestamp, cwd: id === OTHER ? checkout : project },
    { type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: text } },
    { type: "message", id: "a1", parentId: "u1", timestamp, message: { role: "assistant", content: [{ type: "text", text: `Answer ${id}` }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}
const serverLog = createWriteStream(join(artifacts, "server.log"));
let server;
let serverExited;
let browser;
let page;
try {
  const env = createE2EServerEnv(process.env, agentDir, mode);
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "APPDATA", "LOCALAPPDATA"]) {
    mkdirSync(env[key], { recursive: true });
  }
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), mode, "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
  });
  serverExited = once(server, "exit");
  server.stdout.pipe(serverLog, { end: false });
  server.stderr.pipe(serverLog, { end: false });
  const deadline = Date.now() + 120_000;
  while (!(await fetch(`${base}/api/sessions`).catch(() => null))?.ok) {
    assert.equal(server.exitCode, null, "Server exited before readiness; see server.log");
    assert.ok(Date.now() < deadline, "Server readiness timed out; see server.log");
    await delay(250);
  }
  const uiState = async () => (await (await fetch(`${base}/api/sessions/ui-state`)).json()).state;
  const isUnread = async (id) => (await uiState()).sessions[id]?.unreadAt !== undefined;
  /** As another window would. */
  const setUnread = async (id, unread) => {
    const response = await fetch(`${base}/api/sessions/ui-state`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set", ids: [id], unread }),
    });
    assert.ok(response.ok, `ui-state: ${response.status}`);
  };
  const until = async (check, message) => {
    const end = Date.now() + 15_000;
    while (!(await check())) {
      assert.ok(Date.now() < end, message);
      await delay(100);
    }
  };

  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "en-US" });
  // The marks an older version kept in this browser, back on every load like a cache nobody refreshed.
  await context.addInitScript(({ id }) => {
    localStorage.setItem("pi-web:unread-session-ids", JSON.stringify([id]));
  }, { id: OTHER });
  page = await context.newPage();
  page.setDefaultTimeout(mode === "dev" ? 60_000 : 15_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const row = (id) => page.locator(`[data-session-id="${id}"]`);
  const open = async () => {
    await page.goto(`${base}/?session=${OPEN}`, { waitUntil: "domcontentloaded" });
    await page.getByText(`Answer ${OPEN}`, { exact: true }).waitFor();
    await row(OTHER).waitFor();
  };

  // --- Unread: moved to the server once, then the server decides ---
  await open();
  const groups = page.locator(".sidebar-project-tree-group");
  assert.equal(await groups.count(), 1);
  assert.equal(await groups.locator(".sidebar-project-tree-name").innerText(), "alpha");
  await row(OTHER).hover();
  const hint = await row(OTHER).getAttribute("title");
  assert.ok(hint.includes(checkout) && hint.includes("task/second"), hint);
  const { info } = await (await fetch(`${base}/api/sessions/${OTHER}`)).json();
  assert.equal(info.cwd, checkout);
  assert.equal(info.projectRoot, project);
  const tree = await (await fetch(`${base}/api/worktrees?cwd=${encodeURIComponent(checkout)}`)).json();
  assert.equal(tree.currentWorktreePath, checkout);
  assert.equal(tree.projectRoot, project);
  await until(() => isUnread(OTHER), "an old version's unread mark must move to the server");
  await until(async () => (await row(OTHER).getAttribute("class")).includes("is-unread"), "the row must show it");
  await setUnread(OTHER, false);
  await open();
  await until(async () => !(await row(OTHER).getAttribute("class")).includes("is-unread"), "read elsewhere is read here");
  await delay(1_500);
  assert.equal(await isUnread(OTHER), false, "a stale cache must not mark a session unread again");

  // --- The open session is read, unless the user marks it by hand here ---
  await setUnread(OPEN, true);
  await until(async () => !(await isUnread(OPEN)), "a mark from another window must not stay on the open session");
  const more = async (name) => {
    await page.locator(".app-topbar-more-trigger").click();
    await page.locator(".app-topbar-more-menu").getByRole("menuitem", { name }).click();
  };
  await more("Mark as unread");
  await until(() => isUnread(OPEN), "marking the open session by hand must be saved");
  await delay(1_500);
  assert.equal(await isUnread(OPEN), true, "a mark set by hand must stay");

  // --- Filters: the number on a pill is the number of rows behind it ---
  await setUnread(OTHER, true);
  await until(async () => (await page.locator(".sidebar-status-pill.is-unread .sidebar-status-count").textContent()) === "2", "both are counted");
  await page.locator(".sidebar-status-pill.is-unread").click();
  assert.equal(await page.locator(".sidebar-status-triage-list [data-session-id]").count(), 2);
  await page.screenshot({ path: join(artifacts, "unread.png") });
  await page.locator(".sidebar-status-mark-read").click();
  await until(async () => !(await isUnread(OPEN)) && !(await isUnread(OTHER)), "mark all as read must be saved");

  // --- Search: an ID is found by its start, not by any two digits in it ---
  const search = page.locator(".sidebar-search-input");
  await search.fill("12");
  await row(OTHER).waitFor({ state: "detached" });
  await search.fill("5e6f7a8b");
  await row(OTHER).waitFor();
  await search.fill("");
  await row(OPEN).waitFor();

  // --- Project name: Escape drops what was typed, Enter keeps it across a reload ---
  const projectRow = page.locator(".sidebar-project-tree-row").first();
  const rename = async (name, key) => {
    await projectRow.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rename…" }).click();
    const input = page.locator(".sidebar-project-rename-input");
    await input.waitFor();
    await delay(300);
    assert.ok(await input.evaluate((element) => element === document.activeElement), "the name must be ready to type");
    await input.fill(name);
    await page.screenshot({ path: join(artifacts, "rename.png") });
    await input.press(key);
    await input.waitFor({ state: "detached" });
  };
  await rename("Dropped name", "Escape");
  await delay(500);
  assert.deepEqual(Object.values((await uiState()).projectNames ?? {}), [], "Escape must not save the name");
  await rename("Kept name", "Enter");
  await until(async () => Object.values((await uiState()).projectNames ?? {}).includes("Kept name"), "Enter must save the name");
  await open();
  await page.locator(".sidebar-project-tree-name", { hasText: "Kept name" }).waitFor();

  // --- Session name from the row menu ---
  await row(OPEN).click({ button: "right" });
  await page.locator(".session-item-menu").getByRole("menuitem", { name: "Rename", exact: true }).click();
  await delay(300);
  assert.equal(await row(OPEN).locator("input").evaluate((element) => element === document.activeElement), true, "the session name must be ready to type");
  await row(OPEN).locator("input").press("Escape");

  // --- Archive, then Undo ---
  await row(OTHER).click({ button: "right" });
  await page.locator(".session-item-menu").getByRole("menuitem", { name: /archive/i }).click();
  await until(async () => (await uiState()).sessions[OTHER]?.archivedAt !== undefined, "archiving must be saved");
  await page.getByRole("button", { name: "Undo" }).first().click();
  await until(async () => (await uiState()).sessions[OTHER]?.archivedAt === undefined, "Undo must bring it back");
  await row(OTHER).waitFor();

  // --- Show in sidebar unfolds the project ---
  await page.locator(".sidebar-project-tree-row-main").first().click();
  await row(OPEN).waitFor({ state: "detached" });
  await more("Show in sidebar");
  await row(OPEN).waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS: sidebar marks, filters, search, names and archive agree with the server");
} catch (error) {
  await page?.screenshot({ path: join(artifacts, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await browser?.close().catch(() => {});
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    await Promise.race([serverExited, delay(5_000)]);
  }
  serverLog.end();
  rmSync(agentDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
