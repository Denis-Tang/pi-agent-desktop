import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

const dir = "test-results/goal-ui";
await mkdir(dir, { recursive: true });
await build({
  entryPoints: ["e2e/goal-ui.fixture.tsx"],
  bundle: true,
  platform: "browser",
  format: "iife",
  outfile: `${dir}/fixture.js`,
  define: { "process.env": '{"NODE_ENV":"production"}' },
  jsx: "automatic",
  logLevel: "warning",
});

const css = (await Promise.all([
  "app/globals.css",
  "app/settings.css",
  "app/native-theme.css",
].map((path) => readFile(path, "utf8"))))
  .map((sheet) => sheet.replace(/^@import[^;]*;/gm, ""))
  .join("\n");
const js = await readFile(`${dir}/fixture.js`);

const server = createServer((request, response) => {
  const path = new URL(request.url, "http://fixture").pathname;
  response.setHeader(
    "Content-Type",
    path === "/fixture.js"
      ? "text/javascript; charset=utf-8"
      : path === "/style.css"
        ? "text/css"
        : "text/html; charset=utf-8",
  );
  response.end(
    path === "/fixture.js"
      ? js
      : path === "/style.css"
        ? css
        : '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><style>html,body{height:auto!important;overflow:auto!important}</style></head><body style="margin:0"><div id="root"></div><script src="/fixture.js"></script></body></html>',
  );
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

let browser;
try {
  browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined),
    headless: true,
  });

  for (const theme of ["light", "dark"]) {
    for (const width of [1280, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        hasTouch: width <= 390,
        isMobile: width <= 390,
        reducedMotion: "reduce",
      });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.addInitScript(() => {
        localStorage.setItem("pi-locale", "zh-CN");
      });
      await page.goto(base);
      await page.evaluate((mode) => document.documentElement.classList.toggle("dark", mode === "dark"), theme);
      await page.waitForSelector(".goal-active-bar");

      // No horizontal overflow at desktop or mobile widths.
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.equal(overflow, 0, `${theme} ${width}px has horizontal overflow: ${overflow}px`);

      // Verify raw TUI / debug labels never appear anywhere in visible text.
      const bodyText = await page.locator("body").innerText();
      assert.doesNotMatch(bodyText, /Pi Web:Goal/);
      assert.doesNotMatch(bodyText, /pi-goal/);
      assert.doesNotMatch(bodyText, /Goal Mode Stop Hook/);
      assert.doesNotMatch(bodyText, /Present your final verified summary/);
      assert.doesNotMatch(bodyText, /conclude your turn normally/);

      // Capture collapsed default view.
      await page.screenshot({ path: `${dir}/${theme}-${width}-collapsed.png`, fullPage: true });

      // Expand active goal bar, reminder check, and completed tool card, then capture expanded view.
      await page.locator(".goal-active-main").click();
      await page.waitForSelector(".goal-active-full-objective");
      await page.locator(".goal-reminder-header").click();
      await page.waitForSelector(".goal-reminder-body");
      await page.locator(".goal-tool-card.is-completed .goal-tool-header").click();
      await page.waitForSelector(".goal-evidence-list");

      const expandedOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.equal(expandedOverflow, 0, `${theme} ${width}px expanded has horizontal overflow: ${expandedOverflow}px`);

      // Evidence items render as clean list rows (3 checks).
      assert.equal(await page.locator(".goal-evidence-item").count(), 3);

      await page.screenshot({ path: `${dir}/${theme}-${width}-expanded.png`, fullPage: true });

      // Clicking Cancel dismisses the active goal bar cleanly.
      await page.locator(".goal-active-cancel").click();
      assert.equal(await page.locator(".goal-active-bar").count(), 0);
      assert.equal(await page.locator("[data-cancelled-count]").getAttribute("data-cancelled-count"), "1");
      assert.deepEqual(errors, []);
      await page.close();
    }
  }

  console.log(`PASS: goal UI verified across light/dark at 1280px and 390px. Screenshots in ${dir}`);
} finally {
  if (browser) await browser.close();
  server.close();
}
