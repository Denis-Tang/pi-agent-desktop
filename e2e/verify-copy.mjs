import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { build } from "esbuild";
import { chromium } from "playwright";

assert.equal(process.platform, "win32", "Run in an interactive Windows desktop session");
const { outputFiles } = await build({ entryPoints: ["e2e/verify-copy.fixture.tsx"], bundle: true,
  jsx: "automatic", write: false, define: { "process.env.NODE_ENV": '"production"' } });
const server = createServer((request, response) => {
  if (request.url === "/fixture.js") {
    response.setHeader("Content-Type", "text/javascript; charset=utf-8");
    return response.end(outputFiles[0].contents);
  }
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end('<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/fixture.js"></script>');
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const expected = `Pi 剪贴板 ${new Date().toISOString()} ${randomUUID()}`;
let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: false });
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem("pi-locale", "en"));
  await page.goto(`http://127.0.0.1:${server.address().port}/?text=${encodeURIComponent(expected)}`);
  await page.bringToFront();
  await page.locator('.message-user button[title]').filter({ hasText: /Copy|复制/i }).click({ timeout: 10000 });
  const readClipboard = promisify(execFile);
  let matches = false;
  for (let attempt = 0; attempt < 8 && !matches; attempt++) {
    const { stdout } = await readClipboard("powershell.exe", ["-NoProfile", "-STA", "-Command",
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::Write((Get-Clipboard -Raw))"], { windowsHide: true });
    matches = stdout === expected;
    if (!matches) await sleep(100);
  }
  assert.ok(matches, "Windows clipboard did not match the unique test text");
  console.log("PASS: the Windows clipboard matches the copied message.");
} finally {
  await browser?.close();
  server.close();
}
