import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { glb, gltf, mesh, wav, recordMedia } from "./fixtures/cloud-delivery/media.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "test-results/cloud-delivery");
await mkdir(output, { recursive: true });
const bundle = await build({
  absWorkingDir: root, entryPoints: ["e2e/fixtures/cloud-delivery/panel.tsx"], bundle: true,
  format: "esm", splitting: true, outdir: output, write: false, jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
});
const scripts = new Map(bundle.outputFiles.map((file) => ["/" + basename(file.path), file.contents]));
const raw = (await Promise.all(["globals", "settings", "native-theme"].map((name) => readFile(join(root, `app/${name}.css`), "utf8")))).join("\n");
const { css } = await postcss([tailwind({ optimize: false })]).process(raw.replace(/^@import "@xterm.*;$/m, ""), { from: join(root, "app/globals.css") });
const server = createServer((req, res) => {
  if (scripts.has(req.url)) return res.writeHead(200, { "Content-Type": "application/javascript" }).end(scripts.get(req.url));
  if (req.url === "/style.css") return res.writeHead(200, { "Content-Type": "text/css" }).end(css);
  res.writeHead(200, { "Content-Type": "text/html" }).end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><body><script type="module" src="/panel.js"></script>');
});

// Sample the composited frame. WebGL clears the drawing buffer after presentation.
async function checkTriangle(page) {
  const canvas = page.locator(".cloud-deliveries canvas");
  await canvas.waitFor();
  const image = await canvas.screenshot();
  const pixels = await page.evaluate(async (png) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))]));
    const ctx = new OffscreenCanvas(64, 64).getContext("2d");
    ctx.drawImage(bitmap, 0, 0, 64, 64);
    const { data } = ctx.getImageData(0, 0, 64, 64);
    let blue = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 2] > data[i] + 100) blue++;
    return blue;
  }, image.toString("base64"));
  assert.ok(pixels > 80 && pixels < 3500, `expected a blue triangle, got ${pixels}/4096 blue pixels`);
  return pixels;
}

let browser;
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined),
    args: ["--enable-unsafe-swiftshader", "--disable-background-networking"] });
  const studio = await browser.newPage();
  const { png, video } = await recordMedia(studio);
  await studio.close();
  const assets = new Map([
    ["预览/海报 #1&2.png", ["image/png", png]], ["tone.wav", ["audio/wav", wav]], ["clip.webm", ["video/webm", video]],
    ["triangle.glb", ["model/gltf-binary", glb]], ["3d/scene.gltf", ["model/gltf+json", gltf]], ["mesh &.bin", ["application/octet-stream", mesh]],
  ]);
  for (const theme of ["light", "dark"]) for (const width of [1280, 400]) {
    const page = await browser.newPage({ viewport: { width, height: 960 }, colorScheme: theme, reducedMotion: width === 400 ? "reduce" : "no-preference" });
    page.setDefaultTimeout(8000);
    const errors = [], posts = [], gets = [], worker = [];
    page.on("console", (msg) => { if (msg.type() === "error") errors.push(msg.text()); });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(() => {
      if (!localStorage.getItem("pi-locale")) localStorage.setItem("pi-locale", "zh-CN");
    });
    const serverId = "10000000-0000-4000-8000-000000000001";
    const taskId = "20000000-0000-4000-8000-000000000002";
    const id = "30000000-0000-4000-8000-000000000003";
    const task = { id: taskId, repo: "studio/gallery", base: "main", branch: "scene", model: "demo/model", state: "completed", output: "已导出预览文件。" };
    const items = {};
    function file(path, type, state = "saved", size = assets.get(path)?.[1].length ?? 1024) {
      items[path] = state === "downloading" ? { state, received: size / 4 } : state === "failed" ? { state, error: "Transfer failed" } : { state };
      return { path, type, size, auto: state !== "manual", origin: "declared", sha256: "a".repeat(64) };
    }
    const manifest = {
      id, taskId, version: 1, runKey: "40000000-0000-4000-8000-000000000004", title: "展厅预览", createdAt: "2026-12-18T08:00:00.000Z",
      source: { branch: "scene", head: "b".repeat(40), dirty: false }, skipped: [],
      items: [file("预览/海报 #1&2.png", "image"), file("tone.wav", "audio"), file("clip.webm", "video"),
        file("triangle.glb", "model"), file("3d/scene.gltf", "model"), file("mesh &.bin", "other"),
        file("large.mov", "video", "manual", 300 * 1024 ** 2), file("draft.png", "image", "downloading"),
        file("exports/very-long-name-without-spaces-for-a-poster-rendered-at-full-resolution.png", "image", "failed"),
        file("guide.pdf", "document", "remote")],
    };
    const skipped = ["too-large", "excluded", "limit", "unsupported"].map((reason) => ({ path: reason + ".mov", reason }));
    const skippedOnly = { ...manifest, id: "50000000-0000-4000-8000-000000000005", title: "未交付", items: [], skipped, skippedMore: 7 };
    let cold = false, cached = [], sshIssue;
    const snapshot = { deliveries: [{ manifest, items }, { manifest: skippedOnly, items: {} }], syncing: false, offline: false, lastSyncedAt: manifest.createdAt };
    await page.route("**/*", async (route) => {
      const req = route.request();
      const { origin, pathname, searchParams } = new URL(req.url());
      if (origin !== base) { errors.push("External request"); return route.abort(); }
      if (!pathname.startsWith("/api/")) return route.continue();
      if (pathname === "/api/cloud/deliveries/file") {
        const path = searchParams.get("path");
        assert.deepEqual(Object.fromEntries(searchParams), { serverId, taskId, deliveryId: id, path });
        const [contentType, body] = assets.get(path);
        return route.fulfill({ body, contentType });
      }
      assert.equal(req.headers()["x-pi-cloud"], "status");
      if (pathname === "/api/cloud/worker") {
        const { action } = req.postDataJSON();
        worker.push(action);
        if (sshIssue) return route.fulfill({ status: 502, json: { error: "SSH host key verification failed", sshIssue } });
        if (cold) return route.fulfill({ status: 503, json: { error: "Worker unavailable or busy. Check the task status before retrying." } });
        const data = { probe: { installed: true, github: false, authorized: true, models: [task.model] }, list: { tasks: [task] }, status: task };
        return route.fulfill({ json: data[action] });
      }
      assert.equal(pathname, "/api/cloud/deliveries");
      if (req.method() === "POST") {
        const body = req.postDataJSON();
        if (body.action === "remember") {
          assert.equal(body.serverId, serverId);
          cached = body.tasks.map((summary) => {
            assert.deepEqual(Object.keys(summary).sort(), ["base", "branch", "id", "model", "repo", "state"]);
            return { ...summary, updatedAt: new Date().toISOString() };
          });
          return route.fulfill({ json: { ok: true } });
        }
        posts.push(body);
        if (body.action === "download") items[body.path] = { state: "saved" };
        return route.fulfill({ json: { ok: true } });
      }
      if (!searchParams.has("taskId")) {
        assert.deepEqual(Object.fromEntries(searchParams), { serverId });
        return route.fulfill({ json: { tasks: cached } });
      }
      assert.deepEqual(Object.fromEntries(searchParams), { serverId, taskId });
      gets.push(Date.now());
      return route.fulfill({ json: snapshot });
    });
    await page.goto(base);
    await page.getByRole("button", { name: "刷新任务列表" }).and(page.locator(":enabled")).waitFor();
    await page.getByRole("combobox", { name: "此服务器上的任务" }).click();
    await page.getByRole("option", { name: /studio\/gallery/ }).click();
    const panel = page.locator(".cloud-deliveries");
    for (const text of ["展厅预览", "10 个文件", "云端已生成", "正在下载 25%", "已保存到本机", "下载失败", "较大，点击下载"]) {
      await panel.getByText(text, { exact: true }).first().waitFor();
    }
    assert.deepEqual(new Set(worker), new Set(["probe", "list", "status"]));
    const sync = { serverId, taskId, action: "sync" };
    assert.deepEqual(posts, [sync]);
    const row = (name) => panel.getByRole("button", { name });
    await row(/海报/).press("Enter");
    await panel.locator("img").evaluate((img) => img.decode());
    await row(/tone.wav/).click();
    await page.waitForFunction(() => document.querySelector("audio")?.duration === 0.5);
    await row(/clip.webm/).click();
    await page.waitForFunction(() => document.querySelector("video")?.videoWidth === 320);
    await row(/scene.gltf/).click();
    const normal = await checkTriangle(page);
    const canvas = panel.locator("canvas");
    const frame = await canvas.screenshot();
    await page.waitForTimeout(160);
    assert.equal(frame.equals(await canvas.screenshot()), width === 400, "only animate when motion is allowed");
    await canvas.press("=");
    assert.ok(await checkTriangle(page) > normal, "keyboard zoom");
    await row(/triangle.glb/).click();
    await checkTriangle(page);
    await panel.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    assert.equal(await panel.evaluate((el) => [el, el.closest(".worker-task-panel"), document.documentElement]
      .every((node) => node.scrollWidth <= node.clientWidth)), true, "horizontal overflow");
    const path = join(output, `${theme}-${width}.png`);
    await page.screenshot({ path });
    await panel.locator(".cloud-delivery-group").filter({ hasText: "展厅预览" }).getByRole("button", { name: /打开所在文件夹/ }).click();
    await row(/large.mov/).click();
    await row(/large.mov.*已保存到本机/).waitFor();
    assert.deepEqual(posts.slice(1), [
      { serverId, taskId, action: "reveal", deliveryId: id },
      { serverId, taskId, action: "download", deliveryId: id, path: "large.mov" },
    ]);
    const reasons = ["文件过大", "已排除", "达到交付上限", "不支持此类型", "另有 7 个文件已跳过"];
    const skippedText = await panel.innerText();
    items["large.mov"] = { state: "failed", error: "Transfer failed" };
    await row(/large.mov.*下载失败/).waitFor();
    assert.deepEqual({
      remembered: cached[0]?.id, retry: await row(/large.mov/).isEnabled(),
      skipped: reasons.filter(text => skippedText.includes(text)),
    }, { remembered: taskId, retry: true, skipped: reasons });
    await row(/large.mov/).click();
    await row(/large.mov.*已保存到本机/).waitFor();
    assert.deepEqual(posts.at(-1), posts[2]);
    assert.equal(posts.length, 4);
    items["draft.png"] = { state: "saved" };
    items["guide.pdf"] = { state: "saved" };
    snapshot.syncing = true;
    snapshot.offline = true;
    await panel.getByText(/服务器离线，上次同步于/).waitFor();
    await row(/guide.pdf/).click();
    const pdf = panel.locator("a[download]");
    assert.equal(await pdf.getAttribute("href"), `/api/cloud/deliveries/file?${new URLSearchParams({ serverId, taskId, deliveryId: id, path: "guide.pdf" })}`);
    await row(/海报/).click();
    await panel.locator("img").evaluate((img) => img.decode());
    snapshot.syncing = snapshot.offline = false;
    snapshot.workerOutdated = true;
    await panel.getByText("需要在设置里更新 Worker").waitFor();
    const idle = gets.length;
    await page.waitForTimeout(1250);
    assert.equal(gets.length, idle);
    assert.ok(gets.at(-1) - gets.at(-2) >= 900);
    if (width === 1280 && theme === "light") {
      task.state = "running";
      await page.getByRole("button", { name: "刷新任务状态" }).click();
      await page.getByRole("button", { name: "停止任务" }).waitFor();
      assert.deepEqual(posts.filter((p) => p.action === "sync"), [sync]);
      task.state = "failed";
      const synced = page.waitForResponse((res) => res.url().endsWith("/deliveries") && res.request().method() === "POST"
        && res.request().postDataJSON().action === "sync");
      await page.getByRole("button", { name: "刷新任务状态" }).click();
      await synced;
      assert.deepEqual(posts.filter((p) => p.action === "sync"), [sync, sync]);
      await page.route("**/deliveries/file?*triangle.glb", (route) => route.fulfill({ body: "invalid" }));
      await row(/triangle.glb/).click();
      await panel.getByText("无法加载预览。").waitFor();
      await page.evaluate(() => {
        const getContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, ...args) {
          return type === "webgl2" ? null : getContext.call(this, type, ...args);
        };
      });
      await row(/scene.gltf/).click();
      await panel.getByText(/不支持 WebGL 2/).waitFor();
    }
    assert.deepEqual(errors, []);
    if (width === 1280 && theme === "light") {
      cold = true;
      worker.length = posts.length = 0;
      snapshot.workerOutdated = false;
      items["large.mov"] = { state: "failed", error: "Transfer failed" };
      const workerPanel = page.locator(".worker-task-panel");
      const alerts = workerPanel.getByRole("alert");
      const checkColdStart = async (message) => {
        await page.reload();
        await workerPanel.locator(".worker-task-connection > button:enabled").waitFor();
        await workerPanel.locator(".worker-task-history > button:enabled").waitFor();
        assert.deepEqual(await alerts.allTextContents(), [message]);
        assert.doesNotMatch(await workerPanel.innerText(), /Worker unavailable or busy/);
      };
      const offlineMessage = "无法连接服务器，已切换为离线查看。";
      await checkColdStart(offlineMessage);
      await page.getByRole("combobox", { name: "此服务器上的任务" }).click();
      await page.getByRole("option", { name: /studio\/gallery/ }).click();
      await page.getByText("服务器离线，仅可查看本机已保存的成果。").waitFor();
      assert.deepEqual(await alerts.allTextContents(), [offlineMessage]);
      await row(/海报/).click();
      await panel.locator("img").evaluate((img) => img.decode());
      assert.ok(await row(/large.mov/).isDisabled());
      assert.equal(await page.locator(".worker-task-card button:enabled:not(.cloud-deliveries *)").count(), 0);
      assert.deepEqual(worker.sort(), ["list", "probe"]);
      assert.deepEqual(posts, []);
      assert.deepEqual(errors.filter(message => !message.includes("503")), []);
      await workerPanel.evaluate(el => el.scrollTop = 0);
      await page.screenshot({ path: join(output, "cold-offline.png") });
      for (const [locale, message] of [
        ["zh-TW", "無法連線至伺服器，已切換為離線檢視。"],
        ["en", "Could not connect to the server. Switched to offline viewing."],
      ]) {
        await page.evaluate(value => localStorage.setItem("pi-locale", value), locale);
        await checkColdStart(message);
      }
      // A host-key mismatch must read as a security warning, not as "offline".
      sshIssue = "host-key";
      await page.evaluate(() => localStorage.setItem("pi-locale", "zh-CN"));
      await page.reload();
      await workerPanel.locator(".worker-task-connection > button:enabled").waitFor();
      await workerPanel.getByText("SSH 主机密钥验证失败，已停止连接。请核对服务器身份。").waitFor();
      assert.deepEqual(await alerts.allTextContents(), [offlineMessage, "SSH 主机密钥验证失败，已停止连接。请核对服务器身份。"]);
      // Styled as the panel's own error, like the offline notice above it.
      const colors = await alerts.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).color));
      assert.equal(colors[1], colors[0], "host-key alert must use the error colour");
      await workerPanel.evaluate(el => el.scrollTop = 0);
      await page.screenshot({ path: join(output, "host-key-warning.png") });
      sshIssue = undefined;
    }
    await page.close();
    console.log("PASS", path);
  }
} finally {
  await browser?.close();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
}
