import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { build } from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { expect } from "playwright/test";

const out = "test-results/general-settings";
const { outputFiles: [{ text: js }] } = await build({
  entryPoints: ["e2e/servers-settings.fixture.tsx"], bundle: true, platform: "browser", jsx: "automatic", write: false,
  define: { "process.env.NODE_ENV": '"production"' }, logLevel: "warning",
});
const source = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"].map(path => readFile(path, "utf8")))).join("\n");
const { css } = await postcss([tailwind({ optimize: false })]).process(source.replace(/^@import "@xterm.*;$/m, ""), { from: "app/globals.css" });
const server = createServer(({ url }, res) => {
  if (url === "/fixture.js") { res.setHeader("Content-Type", "application/javascript"); res.end(js); return; }
  if (url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(css); return; }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/fixture.js"></script>');
});
const channel = process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined);
const browser = await chromium.launch({ channel });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const { version } = JSON.parse(await readFile('src-tauri/pi-agent-desktop-package.json', 'utf8'));
const nextPatch = version.replace(/\d+$/, n => String(Number(n) + 1));
const fixture = {
  "/api/cloud/servers": { servers: [], revision: "r0" },
  "/api/updates": { components: [{ project: "pi-agent-desktop", currentVersion: version, latestVersion: version, releaseStatus: "available", updateAvailable: false }] },
  "/api/web-auth": { enabled: false },
  "/api/chat-settings": { model: null, thinkingLevel: null, instructions: "", allowedTools: [], instructionsMaxChars: 8000 },
  "/api/chat-workspace": { cwd: "D:/fixture/chats" },
  "/api/models": { modelList: [{ id: "fixture", name: "Example model", provider: "example" }] },
  "/api/artifacts/settings": { enabled: true },
  "/api/session-title/settings": { enabled: true },
  "/api/tools/settings": { isWindows: true, powerShellEnabled: false },
  "/api/terminal/settings": { shell: "auto", defaultShell: "PowerShell 7", options: [{ value: "pwsh", label: "PowerShell 7" }] },
  "/api/network-proxy": { settings: { enabled: false, url: "", noProxy: "" }, effective: { source: "none" }, local: true },
  "/api/relay": { config: null, status: { state: "off" }, devices: [], pending: [], local: true },
  "/api/remote-access": { config: null, tailscale: { state: "missing" }, local: true },
};

let maxError = 0;
function near(actual, expected, label) {
  const error = Math.abs(actual - expected);
  maxError = Math.max(maxError, error);
  assert.ok(error <= 1, `${label}: ${actual}, expected ${expected}`);
}

async function checkLayout(general, singleColumn, phone) {
  const m = await general.evaluate(el => {
    const box = node => {
      const { left, top, right, bottom, width, height } = node.getBoundingClientRect();
      return { left, top, right, bottom, width, height, midY: (top + bottom) / 2 };
    };
    const q = selector => box(el.querySelector(selector));
    const list = selector => [...el.querySelectorAll(selector)].map(box);
    return {
      frame: box(el),
      overview: list(".settings-general-daily > :first-child > section > h3"),
      updates: q(".settings-update-card"), language: q(".settings-language-card"),
      languageOptions: q(".settings-language-options"),
      overviewFills: [".settings-update-card", ".settings-language-card", ".settings-language-options"]
        .map(selector => getComputedStyle(el.querySelector(selector)).backgroundColor),
      chatHeadings: list(".settings-general-chat-pair > section > h3"),
      chat: q(".settings-general-chat-pair > :first-child .settings-chat-options"),
      chats: q(".settings-general-chat-pair > :last-child .settings-chat-options"),
      advancedHeadings: list(".settings-general-group .settings-general-col > :first-child > h3"),
      advanced: list(".settings-general-group .settings-general-col > :first-child > .settings-option-list"),
      switches: list(".settings-chat-switch-option > .config-switch"),
      switchLabels: list(".settings-chat-switch-option:has(> .config-switch) > span"),
      sliders: list(".settings-chat-range-option > input"), resets: list(".settings-chat-reset"),
      proxySwitch: q(".network-proxy-section .config-switch"),
      proxyText: q(".network-proxy-section .settings-option-text"),
      proxyInput: q(".network-proxy-section .mcp-add-input"),
      localeButtons: list(".settings-language-option"),
      overflow: [el, ...el.querySelectorAll(".settings-general-section, .settings-chat-option, .settings-option-list")]
        .filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className),
    };
  });
  assert.deepEqual(m.overflow, [], "General settings must not scroll horizontally");
  const left = m.overview[0].left;
  near(m.chatHeadings[0].left, left, "overview and chat leading edge");
  near(m.advancedHeadings[0].left, left, "advanced leading edge");
  near(m.updates.left - m.frame.left, m.frame.right - (singleColumn ? m.updates.right : m.language.right), "symmetric page gutters");
  for (const [card, heading] of [[m.updates, m.overview[0]], [m.language, m.overview[1]], [m.chat, m.chatHeadings[0]], [m.chats, m.chatHeadings[1]]]) {
    near(card.left, heading.left, "card and heading leading edge");
    near(card.width, m.updates.width, "card widths");
  }
  if (singleColumn) {
    for (const card of [m.language, m.chat, m.chats, ...m.advanced]) {
      near(card.left, left, "stacked card leading edge");
      near(card.right, m.updates.right, "stacked card trailing edge");
    }
    assert.ok(m.updates.bottom < m.language.top && m.language.bottom < m.chat.top && m.chat.bottom < m.chats.top);
  } else {
    near(m.overview[0].top, m.overview[1].top, "overview heading baselines");
    near(m.updates.top, m.language.top, "overview cards top edges");
    near(m.updates.bottom, m.language.bottom, "overview cards bottom edges");
    for (const choice of m.localeButtons) near(choice.midY, m.language.midY, "language choice centered on the card");
    near(m.chatHeadings[0].top, m.chatHeadings[1].top, "chat heading baselines");
    near(m.chat.top, m.chats.top, "chat cards top edges");
    near(m.language.left, m.chats.left, "right column leading edge");
    near(m.advancedHeadings[0].top, m.advancedHeadings[1].top, "advanced heading baselines");
    near(m.advanced[1].left, m.chats.left, "advanced right column leading edge");
  }
  m.switches.forEach((control, i) => {
    near(control.midY, m.switchLabels[i].midY, "switch centered beside label text");
    near(control.right, m.sliders[0].right, "switch and range trailing edge");
  });
  for (const control of [...m.sliders, ...m.resets]) near(control.right, m.sliders[0].right, "range and reset trailing edge");
  near(m.proxySwitch.midY, m.proxyText.midY, "proxy switch centered beside its description");
  near(m.proxyInput.left, m.proxyText.left, "proxy form leading inset");
  near(m.proxyInput.right, m.proxySwitch.right, "proxy form trailing inset");
  assert.equal(m.overviewFills[1], m.overviewFills[0], "language and version use the same surface");
  assert.equal(m.overviewFills[2], "rgba(0, 0, 0, 0)", "no second surface behind the language choices");
  for (const choice of m.localeButtons) {
    near(choice.top - m.languageOptions.top, 4, "language segment top inset");
    near(m.languageOptions.bottom - choice.bottom, 4, "language segment bottom inset");
  }
  if (phone) assert.ok(m.localeButtons.every(item => item.height >= 44), "touch targets stay at least 44px");
}

try {
  await mkdir(out, { recursive: true });
  for (const { width, height, theme, phone, narrow, update, name } of [
    { width: 1280, height: 900, theme: "light", name: "desktop-light" },
    { width: 1280, height: 900, theme: "dark", name: "desktop-dark" },
    { width: 1280, height: 900, theme: "dark", update: true, name: "desktop-dark-update" },
    { width: 920, height: 900, theme: "light", narrow: true, name: "desktop-narrow" },
    { width: 390, height: 844, theme: "light", phone: true, name: "phone-light" },
    { width: 320, height: 800, theme: "dark", phone: true, name: "phone-dark" },
  ]) {
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce", isMobile: phone, hasTouch: phone });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(({ theme, phone }) => {
      localStorage.setItem("pi-theme", theme);
      localStorage.setItem("pi-locale", "zh-CN");
      if (!phone) {
        Object.defineProperty(navigator, "platform", { value: "Win32" });
        window.__TAURI_INTERNALS__ = { invoke: async command => {
          if (command === "plugin:autostart|is_enabled") return false;
          throw new Error(`Unexpected native command: ${command}`);
        } };
      }
    }, { theme, phone });
    await page.route("**/*", route => {
      const req = route.request();
      const target = new URL(req.url());
      if (target.origin !== url) return route.abort();
      if (!target.pathname.startsWith("/api/")) return route.continue();
      assert.equal(req.method(), "GET");
      const json = fixture[target.pathname];
      if (update && target.pathname === "/api/updates") {
        return route.fulfill({ json: { components: [{ ...json.components[0], latestVersion: nextPatch, updateAvailable: true }] } });
      }
      return json ? route.fulfill({ json }) : route.fulfill({ status: 404, json: {} });
    });
    await page.goto(`${url}/${phone ? "?home" : ""}`);
    await page.getByRole("button", { name: "常规", exact: true }).click();
    const general = page.locator(".settings-general:visible");
    if (update) await expect(general.locator(".settings-updates-note")).toBeVisible();
    else await expect(general.locator(".settings-update-status")).toContainText("当前已是最新版本");
    await expect(general.locator("#settings-chats-model")).toBeEnabled();
    await expect(general.locator(".settings-chat-switch-option .config-switch:disabled")).toHaveCount(0);
    await expect(general.locator(".settings-terminal-option [role=combobox]")).toBeEnabled();
    await expect(general.locator(".network-proxy-section input").first()).toBeEnabled();
    if (!phone) await expect(general.locator(".settings-general-desktop .config-switch").nth(1)).toBeEnabled();

    await checkLayout(general, phone || narrow, phone);
    await page.mouse.move(0, 0);
    await page.screenshot({ path: `${out}/${name}-top.png` });
    const thinking = general.locator(".settings-chat-switch-option").first().getByRole("switch");
    await thinking.click();
    await expect(thinking).toHaveAttribute("aria-checked", "true");
    const widthSlider = general.locator("#settings-chat-content-width");
    const original = await widthSlider.inputValue();
    await widthSlider.press("ArrowRight");
    assert.notEqual(await widthSlider.inputValue(), original);
    await general.locator(".settings-chat-reset").first().click();
    await expect(widthSlider).toHaveValue(original);
    const model = general.locator("#settings-chats-model");
    await model.click();
    await expect(page.getByRole("option", { name: /Example model/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("option", { name: /Example model/ })).toHaveCount(0);
    await general.locator(".settings-chats-details summary").click();
    await expect(general.locator(".settings-chats-details")).toHaveAttribute("open", "");
    await page.mouse.move(0, 0);
    await page.screenshot({ path: `${out}/${name}-chat.png` });
    await general.locator(".settings-general-group-title").evaluate(el => el.scrollIntoView());
    await page.screenshot({ path: `${out}/${name}-advanced.png` });
    await general.locator(".settings-general-about").evaluate(el => el.scrollIntoView());
    await page.screenshot({ path: `${out}/${name}-bottom.png` });
    const english = general.getByRole("radio", { name: "English", exact: true });
    await english.click();
    await expect(english).toHaveAttribute("aria-checked", "true");
    await checkLayout(general, phone || narrow, phone);
    if (width === 320) {
      await general.evaluate(el => { el.scrollTop = 0; });
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${out}/${name}-english.png` });
    }
    if (phone) {
      await page.locator(".settings-phone-back").click();
      await expect(page.locator(".settings-phone-home")).toBeVisible();
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`PASS: General settings in 6 desktop/phone configurations × 2 locales; max guide/centering deviation: ${maxError.toFixed(2)}px.`);
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
