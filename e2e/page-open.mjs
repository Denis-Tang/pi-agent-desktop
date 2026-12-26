// Tasks and Scheduled must open however much else is open. A browser gives the app
// about six connections, and a stream (EventSource) keeps one until it closes: once
// streams hold them all, a click on a page waits forever for its code or its data.
// So this counts, on a page with everything open, instead of timing: how many
// connections stay held, and what a click on each page still has to fetch.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createE2EServerEnv } from "../scripts/e2e-server-env.mjs";

/** App events, the open session, all terminals, and the file or side chat in the right panel. */
const MAX_HELD_CONNECTIONS = 4;
const TERMINALS = 4;

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const mode = process.env.E2E_SERVER_MODE || "dev";
assert.ok(mode === "dev" || mode === "start", "E2E_SERVER_MODE must be dev or start");
assert.ok(mode !== "dev" || !existsSync(join(root, ".next/dev/lock")), "Use a checkout without an active dev server");
const artifacts = join(root, "test-results/page-open");
mkdirSync(artifacts, { recursive: true });
const agentDir = mkdtempSync(join(tmpdir(), "pi-web-page-open-"));
const project = join(agentDir, "project");
const sessionDir = join(agentDir, "sessions", "e2e");
mkdirSync(project);
mkdirSync(sessionDir, { recursive: true });
writeFileSync(join(project, "notes.txt"), "PAGE OPEN FIXTURE\n");
// One terminal per folder, and a session in each: a shell only starts in a known project.
const terminals = Array.from({ length: TERMINALS }, (_, i) => {
  const cwd = join(agentDir, `terminal-${i}`);
  mkdirSync(cwd);
  return { id: String(i + 1).repeat(32), cwd };
});
const timestamp = new Date().toISOString();
const MAIN = "page-open-main";
for (const [id, cwd] of [[MAIN, project], ...terminals.map(({ cwd }, i) => [`page-open-${i}`, cwd])]) {
  writeFileSync(join(sessionDir, `2026-08-23T00-00-00-000Z_${id}.jsonl`), [
    { type: "session", version: 3, id, timestamp, cwd },
    { type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: `Question ${id}` } },
    { type: "message", id: "a1", parentId: "u1", timestamp, message: { role: "assistant", content: [{ type: "text", text: `Answer ${id}` }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}
const serverLog = createWriteStream(join(artifacts, "server.log"));
let server;
let serverExited;
let base;
let browser;
let page;
let stillHeld = () => [];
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
  base = `http://127.0.0.1:${port}`;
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
  for (const { id, cwd } of terminals) {
    const response = await fetch(`${base}/api/terminal`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, cwd, cols: 80, rows: 24 }),
    });
    assert.ok(response.ok, `terminal ${id}: ${response.status}`);
  }

  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "en-US" });
  await context.addInitScript(({ tabs }) => {
    if (sessionStorage.getItem("pi-web:terminal-tabs")) return;
    localStorage.setItem("pi-web:terminal-position", "bottom");
    sessionStorage.setItem("pi-web:terminal-tabs", JSON.stringify({
      tabs, activeId: null, open: false, dockActiveId: tabs[0].id, dockOpen: true,
    }));
  }, { tabs: terminals });
  page = await context.newPage();
  page.setDefaultTimeout(mode === "dev" ? 60_000 : 15_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // Every request that holds a connection: sent, and neither finished nor failed.
  const inFlight = new Set();
  const started = [];
  page.on("request", (request) => {
    if (!request.url().startsWith(base)) return;
    inFlight.add(request);
    started.push(request);
  });
  page.on("requestfinished", (request) => inFlight.delete(request));
  page.on("requestfailed", (request) => inFlight.delete(request));
  const paths = (requests) => [...requests].map((request) => {
    const url = new URL(request.url());
    return `${url.pathname}${url.searchParams.has("type") ? `?type=${url.searchParams.get("type")}` : ""}`;
  });
  stillHeld = () => paths(inFlight);
  /** What is still held once nothing new has started for a while. */
  const settled = async () => {
    for (let round = 0; ; round += 1) {
      assert.ok(round < 15, `requests never stop: ${paths(started.slice(-10)).join(", ")}`);
      const before = started.length;
      const held = inFlight.size;
      await delay(1_500);
      if (started.length === before && inFlight.size === held) return paths(inFlight).sort();
    }
  };

  await page.goto(`${base}/?session=${MAIN}`, { waitUntil: "domcontentloaded" });
  await page.getByText(`Answer ${MAIN}`, { exact: true }).waitFor();
  // Not `settled()` yet: where streams use up the connections, this never settles.
  await page.locator(`.terminal-panel`).nth(TERMINALS - 1).waitFor({ state: "attached" });
  await page.locator('.app-topbar button[aria-label="Show workspace"]').click();
  const panel = page.locator("#file-panel");
  const showFileList = panel.locator('.file-tree-toggle[aria-label="Show file list"]');
  if (await showFileList.isVisible()) await showFileList.click();
  await panel.getByRole("button", { name: "notes.txt" }).first().click();
  await panel.getByText("PAGE OPEN FIXTURE").first().waitFor();
  await page.waitForFunction((count) => document.querySelectorAll('.terminal-panel[data-status="ready"]').length === count, TERMINALS);

  const held = await settled();
  console.log(`Held connections with a session, ${TERMINALS} terminals and a file open:\n  ${held.join("\n  ")}`);
  assert.ok(held.length <= MAX_HELD_CONNECTIONS,
    `${held.length} connections stay held, at most ${MAX_HELD_CONNECTIONS} may: of the browser's six the rest load pages. `
    + `Put a new app-wide event on lib/app-event-stream.ts instead of a new stream.\n${held.join("\n")}`);
  assert.ok(held.some((path) => path.endsWith("?type=watch")), "the file is watched, so this is the full case");
  const terminalStream = [...inFlight].find((request) => new URL(request.url()).pathname === "/api/terminal/events");
  assert.equal(new URL(terminalStream?.url() ?? base).searchParams.getAll("t").length, TERMINALS, "one stream carries every terminal");

  for (const [name, row, view] of [
    ["Tasks", ".sidebar-tasks-row", ".tasks-view"],
    ["Scheduled", ".sidebar-scheduled-row:not(.sidebar-tasks-row):not(.sidebar-artifacts-row)", ".scheduled-view:not(.tasks-view)"],
  ]) {
    const before = started.length;
    await page.locator(row).click();
    await page.locator(view).waitFor();
    assert.deepEqual(await settled(), held, `${name} must not hold a connection of its own`);
    const fetched = started.slice(before);
    const code = fetched.filter((request) => request.resourceType() === "script");
    const data = paths(fetched.filter((request) => new URL(request.url()).pathname.startsWith("/api/")));
    console.log(`${name}: ${code.length} code files and ${data.length} API requests after the click (${data.join(", ") || "none"})`);
    assert.deepEqual(paths(code), [], `${name}'s code must be loaded before it is clicked`);
    assert.ok(data.length <= 4, `${name} makes ${data.length} API requests to open: ${data.join(", ")}`);
  }

  // The shells behind the pages kept their one stream through all of it.
  for (const { id } of terminals) assert.equal((await fetch(`${base}/api/terminal/${id}`)).status, 200);
  assert.deepEqual(errors, []);
  console.log("PASS: Tasks and Scheduled open with every kind of stream held");
} catch (error) {
  // A page that cannot load anything more fails at whatever step comes next; this says why.
  console.error(`Connections held or waiting at the failure:\n  ${stillHeld().join("\n  ")}`);
  await page?.screenshot({ path: join(artifacts, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await browser?.close().catch(() => {});
  if (server && server.exitCode === null) {
    // Windows keeps each fixture directory locked while its PTY is alive.
    await Promise.allSettled(terminals.map(({ id }) => fetch(`${base}/api/terminal/${id}`, {
      method: "DELETE", signal: AbortSignal.timeout(5_000),
    })));
    server.kill("SIGTERM");
    await Promise.race([serverExited, delay(5_000)]);
  }
  serverLog.end();
  rmSync(agentDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
