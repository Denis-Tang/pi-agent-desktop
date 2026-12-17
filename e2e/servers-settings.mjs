import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { build } from "esbuild";
import { chromium } from "playwright";
import { expect } from "playwright/test";

const out = "test-results/servers-settings";
const { outputFiles: [{ text: js }] } = await build({
  entryPoints: ["e2e/servers-settings.fixture.tsx"], bundle: true, platform: "browser", jsx: "automatic", write: false,
  define: { "process.env.NODE_ENV": '"production"' }, logLevel: "warning",
});
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"].map(path => readFile(path, "utf8"))))
  .map(source => source.replace(/^@import[^;]*;/gm, "")).join("\n");
const server = createServer((req, res) => {
  if (req.url === "/fixture.js") { res.setHeader("Content-Type", "text/javascript"); res.end(js); return; }
  if (req.url.startsWith("/api/")) { res.writeHead(404); res.end(); return; }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script src="/fixture.js"></script>`);
});
const channel = process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined);
const browser = await chromium.launch({ channel });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const first = { id: "692b5224-6473-4d3a-87e7-31f20c8585b5", name: "Build box", sshHost: "build-office", enabled: true };
const secret = "unpublished-internal-path";

async function fixture({ width, theme, locale, home = false, failLoad = false }) {
  const page = await browser.newPage({ viewport: { width, height: 840 }, reducedMotion: "reduce", hasTouch: home });
  const errors = [];
  page.on("pageerror", cause => errors.push(cause.message));
  const state = { servers: [first], revision: "r0", getCount: 0, puts: [], probes: [], failLoad, failStatus: false, putError: 0 };
  await page.addInitScript(({ theme, locale }) => {
    localStorage.setItem("pi-locale", locale);
    localStorage.setItem("pi-theme", theme);
  }, { theme, locale });
  await page.route("**/api/cloud/servers", async route => {
    const req = route.request();
    if (req.method() === "GET") {
      state.getCount++;
      if (state.failLoad) return route.fulfill({ status: 503, json: { error: secret } });
    } else {
      assert.equal(req.method(), "PUT");
      assert.match(req.headers()["content-type"], /application\/json/);
      const data = req.postDataJSON();
      state.puts.push(data);
      if (state.putError) return route.fulfill({ status: state.putError, json: { error: secret } });
      assert.equal(data.revision, state.revision);
      state.servers = data.servers;
      state.revision = `r${state.puts.length}`;
    }
    return route.fulfill({ json: { servers: state.servers, revision: state.revision } });
  });
  await page.route("**/api/cloud/status?server=*", async route => {
    assert.equal(route.request().method(), "GET");
    state.probes.push(new URL(route.request().url()).searchParams.get("server"));
    if (state.failStatus) return route.fulfill({ status: 503, json: { error: secret } });
    if (state.controllerIssue) return route.fulfill({ json: {
      online: false, worker: false, vpn: false, debian: false, docker: false, controllerIssue: state.controllerIssue,
    } });
    return route.fulfill({ json: { online: true, worker: false, vpn: false, debian: true, docker: false } });
  });
  await page.goto(home ? `${url}/?home` : url);
  return { page, state, errors, section: page.locator(".servers-settings") };
}

try {
  await mkdir(out, { recursive: true });
  const { page, state, errors, section } = await fixture({ width: 1280, theme: "light", locale: "en", failLoad: true });
  const button = (name, scope = section) => scope.getByRole("button", { name, exact: true });
  const row = name => section.getByRole("listitem").filter({ has: page.getByRole("heading", { name, exact: true }) });
  const changes = count => expect(page.locator("html")).toHaveAttribute("data-changes", String(count));
  const start = row(first.name);
  const name = section.getByRole("textbox", { name: "Name", exact: true });
  const alias = section.getByRole("textbox", { name: "SSH Host alias", exact: true });
  const save = button("Save");

  await expect(section.getByRole("alert")).toHaveText("Could not load server configurations.");
  state.failLoad = false;
  await button("Retry").click();
  await expect(start).toBeVisible();
  await expect(page.getByRole("button", { name: "Development servers", exact: true })).toHaveAttribute("aria-current", "page");
  assert.deepEqual(state.probes, []);
  await button("Test connection", start).click();
  await expect(start.locator("dl")).toBeVisible();
  assert.deepEqual(await start.locator("dt").allTextContents(), ["SSH", "Worker", "VPN", "Debian", "Docker"]);
  assert.deepEqual(await start.locator("dd").allTextContents(), ["Reachable", "Unavailable", "Not verified", "Available", "Unavailable"]);
  await page.screenshot({ path: `${out}/desktop-light.png` });
  state.failStatus = true;
  await button("Test connection", start).click();
  await expect(start.getByText("Could not complete the connection test.", { exact: false })).toBeVisible();
  await expect(page.getByText(secret)).toHaveCount(0);
  state.failStatus = false;
  state.controllerIssue = "not-configured";
  await button("Test connection", start).click();
  await expect(start.getByText(/SSH not tested.*PI_WEB_CLOUD_CONTROLLER/)).toBeVisible();
  await expect(start.locator("dl")).toHaveCount(0);
  state.controllerIssue = null;

  await button("Add server").click();
  await expect(name).toBeFocused();
  await expect(section.getByText("~/.ssh/config", { exact: false })).toBeVisible();
  await expect(section.getByText("ssh dev-box", { exact: false })).toBeVisible();
  await name.fill(" "); await alias.fill("ssh -p 22 build-office"); await save.click();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(alias).toHaveAttribute("aria-invalid", "true");
  await name.fill("A".repeat(49)); await alias.fill("a".repeat(101)); await save.click();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(alias).toHaveAttribute("aria-invalid", "true");
  await name.fill(" BUILD BOX "); await alias.fill("BUILD-OFFICE"); await save.click();
  await expect(section.getByText("A server already uses this name.")).toBeVisible();
  await expect(section.getByText("A server already uses this SSH alias.")).toBeVisible();
  assert.equal(state.puts.length, 0);
  await name.fill(" Second node "); await alias.fill("second-node");
  state.putError = 400;
  await save.click();
  await expect(section.getByRole("alert")).toContainText("The configuration was rejected.");
  await expect(name).toHaveValue(" Second node ");
  await expect(page.getByText(secret)).toHaveCount(0);
  await expect(page.locator("html")).not.toHaveAttribute("data-changes", /./);
  state.putError = 0;
  await save.click();
  await changes(1);
  const added = state.servers[1];
  assert.match(added.id, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
  assert.deepEqual(state.servers, [first, { id: added.id, name: "Second node", sshHost: "second-node", enabled: true }]);

  const second = row("Second node");
  await button("Edit", second).click();
  await alias.fill("second-updated");
  await button("Test connection", second).click();
  await expect(second.locator("dl")).toBeVisible();
  assert.equal(state.probes.at(-1), added.id);
  assert.equal(state.servers[1].sshHost, "second-node");
  await save.click();
  await changes(2);
  await expect(second.getByText("second-updated")).toBeVisible();
  await expect(second.locator("dl")).toHaveCount(0);
  assert.equal(state.servers[1].id, added.id);
  const toggle = second.getByRole("switch", { name: "Enable Second node" });
  await toggle.click(); await changes(3);
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(button("Test connection", second)).toBeDisabled();
  await toggle.click(); await changes(4);
  await expect(button("Test connection", second)).toBeEnabled();

  await button("Remove configuration", second).click();
  const confirm = page.getByRole("dialog", { name: "Remove this server configuration?" });
  await expect(confirm).toContainText("No data, files or tasks on the phone or server are deleted.");
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(button("Remove configuration", second)).toBeFocused();
  assert.equal(state.servers.length, 2);
  await button("Remove configuration", second).click();
  await button("Remove configuration", confirm).click(); await changes(5);
  await expect(second).toHaveCount(0);
  assert.deepEqual(state.servers, [first]);

  const loads = state.getCount;
  state.putError = 409;
  state.servers = [{ ...first, name: "Updated elsewhere" }]; state.revision = "other";
  await start.getByRole("switch").click();
  await expect(section.getByRole("alert")).toContainText("The configuration changed elsewhere.");
  await expect(row("Updated elsewhere")).toBeVisible();
  assert.equal(state.getCount, loads + 1);
  await changes(5);
  state.putError = 0;
  await row("Updated elsewhere").getByRole("switch").click();
  await changes(6);
  assert.equal(state.puts.at(-1).revision, "other");
  assert.deepEqual(errors, []);
  await page.close();

  for (const [width, theme, locale, label, add] of [
    [390, "dark", "zh-CN", "开发服务器", "新增服务器"],
    [320, "light", "zh-TW", "開發伺服器", "新增伺服器"],
  ]) {
    const { page, section, state, errors } = await fixture({ width, theme, locale, home: true });
    await page.getByRole("button", { name: label, exact: true }).click();
    await expect(section.getByRole("heading", { name: label, exact: true })).toBeVisible();
    await section.getByRole("button", { name: add, exact: true }).click();
    await expect(section.getByRole("textbox").first()).toBeFocused();
    assert.ok(await section.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await section.getByRole("textbox").last().evaluate(el => el.getBoundingClientRect().right <= innerWidth));
    await page.screenshot({ path: `${out}/${locale}-${width}-${theme}.png` });
    await page.goBack();
    await expect(page.getByRole("button", { name: label, exact: true })).toBeVisible();
    assert.deepEqual(state.puts, []);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("PASS: Development servers on desktop and two phone widths; three locales; settings navigation, validation, saved-only status, CRUD, confirmation, 400, 409 and retry.");
} finally {
  await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
