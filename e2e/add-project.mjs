// The sidebar through the real app, with only the native dialog result and model faked.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect } from "playwright/test";
import { chromium } from "playwright";
import { createE2EServerEnv } from "../scripts/e2e-server-env.mjs";
import { FAUX_MODEL, FAUX_PROVIDER, fauxExtensionSource } from "./send-reply.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const agentDir = await mkdtemp(join(tmpdir(), "pi-web-add-project-"));
const projectName = "new-empty-project";
const project = join(agentDir, projectName);
const restoredProjects = ["restored-row-project", "restored-plus-project"].map(name => ({ name, root: join(agentDir, name) }));
const savedProjects = Object.fromEntries(restoredProjects.map(({ root }) => [root, { root, addedAt: 1 }]));
let server, exited, browser;
try {
  // Give the server OS plumbing but no inherited account/model environment.
  const osEnv = Object.fromEntries(["PATH", "SystemRoot", "ComSpec", "TEMP", "TMP", "LANG"].flatMap(key => (
    process.env[key] === undefined ? [] : [[key, process.env[key]]]
  )));
  const env = createE2EServerEnv(osEnv, agentDir, "dev");
  await Promise.all(["HOME", "APPDATA", "LOCALAPPDATA"].map(key => mkdir(env[key], { recursive: true })));
  await mkdir(join(agentDir, "extensions"));
  await writeFile(join(agentDir, "extensions", "e2e-faux.js"), fauxExtensionSource);
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: FAUX_PROVIDER, defaultModel: FAUX_MODEL }));
  // Simulate a cold start with folders remembered on disk but no runtime grants or sessions.
  await Promise.all(restoredProjects.map(({ root }) => mkdir(root)));
  await writeFile(join(agentDir, "pi-web-session-state.json"), JSON.stringify({ version: 1, revision: 1, sessions: {}, projects: savedProjects }));

  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), "dev", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root,
    env: { ...env, PI_WEB_DISABLE_RELAY: "1", PI_WEB_DISABLE_SCHEDULER: "1" },
    stdio: "inherit",
  });
  exited = once(server, "exit");
  const deadline = Date.now() + 120_000;
  while (!await fetch(`${base}/api/home`, { signal: AbortSignal.timeout(3000) }).then(res => res.ok, () => false)) {
    assert.ok(Date.now() < deadline && server.exitCode === null, "dev server did not become ready");
    await delay(250);
  }

  browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined) });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(30_000);
  const ui = expect.configure({ timeout: 30_000 });
  const validationRequests = [];
  page.on("request", req => {
    if (new URL(req.url()).pathname === "/api/cwd/validate") validationRequests.push(req.postDataJSON());
  });
  await page.route("**/*", route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.addInitScript(() => {
    localStorage.setItem("pi-locale", "en");
    Object.defineProperty(navigator, "platform", { value: "Win32" });
    window.dialogCalls = [];
    window.folderSelection = null;
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: () => 1,
      invoke: async (command, args) => {
        if (command === "plugin:dialog|open") {
          window.dialogCalls.push(args.options);
          return window.folderSelection;
        }
        return null;
      },
    };
  });
  await page.goto(base, { waitUntil: "domcontentloaded" });
  const add = page.getByRole("button", { name: "Add project", exact: true }).and(page.locator(".sidebar-project-tree-add"));
  await ui(page.getByRole("button", { name: "New chat", exact: true }).first()).toBeEnabled();
  const projectRow = name => page.locator(".sidebar-project-tree-group").filter({ has: page.getByText(name, { exact: true }) });
  const row = projectRow(projectName);
  const projectState = async () => {
    const response = await fetch(`${base}/api/sessions/ui-state`);
    assert.ok(response.ok);
    return (await response.json()).state;
  };

  const filter = page.locator(".sidebar-search-input");
  await filter.fill("previous session filter");
  await page.locator(".sidebar-project-tree-title", { hasText: "Projects" }).hover();
  await add.click();
  await page.waitForFunction(() => window.dialogCalls.length === 1);
  assert.deepEqual(await page.evaluate(() => window.dialogCalls[0]), {
    directory: true, multiple: false, defaultPath: undefined, title: "Select project folder",
  });
  assert.deepEqual(validationRequests, [], "cancel does not validate or authorize a path");
  await ui(filter).toHaveValue("previous session filter");
  assert.deepEqual((await projectState()).projects, savedProjects, "cancel does not register a project");
  await ui(row).toHaveCount(0);

  // Simulate creating and confirming a new directory within the OS dialog.
  await mkdir(project);
  const oldRoot = process.platform === "win32" ? project.toUpperCase() : project;
  const pin = await fetch(`${base}/api/sessions/ui-state`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "pin-project", projectKey: oldRoot, root: oldRoot, pinned: true }),
  });
  assert.ok(pin.ok);
  const pinnedProjects = (await pin.json()).state.projects;
  await page.evaluate(value => { window.folderSelection = value; }, project);
  const writeGate = Promise.withResolvers();
  await page.route("**/api/sessions/ui-state", async route => {
    if (route.request().method() === "POST") await writeGate.promise;
    await route.continue();
  });
  const persisted = page.waitForResponse(res => new URL(res.url()).pathname === "/api/sessions/ui-state" && res.request().method() === "POST");
  try {
    await add.click();
    await ui(row).toBeVisible();
    await ui(filter).toHaveValue("");
    assert.deepEqual((await projectState()).projects, pinnedProjects, "the row is visible before the write completes");
  } finally {
    writeGate.resolve();
  }
  assert.ok((await persisted).ok());
  assert.deepEqual(validationRequests, [{ cwd: project }]);
  const registered = (await projectState()).projects;
  assert.equal(registered[oldRoot].root, project);
  assert.equal(registered[oldRoot].pinnedAt, pinnedProjects[oldRoot].pinnedAt, "re-adding keeps the legacy pin");
  await ui(row.locator(".session-item")).toHaveCount(0);
  const sessionsDir = join(agentDir, "sessions");
  const sessionFiles = async () => (await readdir(sessionsDir, { recursive: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  })).filter(path => path.endsWith(".jsonl"));
  assert.deepEqual(await sessionFiles(), [], "adding a folder creates no session file");

  await page.reload({ waitUntil: "domcontentloaded" });
  await ui(row).toBeVisible();
  const models = cwd => fetch(`${base}/api/models?cwd=${encodeURIComponent(cwd)}`);
  for (const [index, { name, root }] of restoredProjects.entries()) {
    const restoredRow = projectRow(name);
    await ui(restoredRow).toBeVisible();
    assert.equal((await models(root)).status, 403, "a saved row does not authorize reads on its own");
    const validation = page.waitForResponse(res => (
      new URL(res.url()).pathname === "/api/cwd/validate" && res.request().postDataJSON()?.cwd === root
    ));
    if (index === 0) await restoredRow.getByRole("treeitem").click();
    else {
      await restoredRow.locator(".sidebar-project-tree-row").hover();
      await restoredRow.getByRole("button", { name: /new (session|task)/i }).click();
      await page.waitForURL(url => url.searchParams.get("cwd") === root);
    }
    assert.ok((await validation).ok());
    assert.equal((await models(root)).status, 200, "explicitly opening an empty project authorizes normal model lookup");
  }
  await row.locator(".sidebar-project-tree-row").hover();
  await row.getByRole("button", { name: /new (session|task)/i }).click();
  await page.waitForURL(url => url.searchParams.get("cwd") === project);
  assert.deepEqual(await sessionFiles(), [], "starting a blank draft still creates no session file");
  const prompt = "First prompt in the added project";
  const composer = page.locator("textarea").last();
  await composer.fill(prompt);
  await composer.press("Enter");
  await ui(page.getByText(`E2E faux reply to: ${prompt}.`, { exact: false }).first()).toBeVisible();
  await ui(row.locator(".session-item")).toHaveCount(1);
  await ui(row).toHaveCount(1);
  await ui(page.locator(".sidebar-project-tree-group").first()).toContainText(projectName);
  assert.equal((await sessionFiles()).length, 1);
  console.log("PASS: native cancel, optimistic add, legacy pin after first send, and explicit cold folder validation via row and +");
} finally {
  await browser?.close();
  if (server?.exitCode === null && server.signalCode === null) {
    server.kill();
    await exited;
  }
  await rm(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
