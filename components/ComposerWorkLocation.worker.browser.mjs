import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";

const primary = { id: "worker-one", name: "Primary SSH", sshHost: "ssh-one", enabled: true };
const secondary = { id: "worker-two", name: "Alternate SSH", sshHost: "ssh-two", enabled: true };
const disabled = { id: "worker-off", name: "Disabled SSH", sshHost: "ssh-off", enabled: false };
const model = "fixture/test-model";
const featureId = "8cf41a12-3b25-4eec-bb7f-f72712daafb4";
const sha = (label) => label.repeat(40);
const repo = "example-org/public-repo";
const feature = { id: featureId, repo: "example-org/existing-feature", base: "feature/existing", branch: "feature/existing", state: "completed", output: "Restored feature output", model };
const prRecord = (number, head, repo) => ({ number, head, url: `https://github.com/${repo}/pull/${number}`, state: "open" });

test("the retained Worker panel recovers tasks and publishes or merges only by an explicit action", async (t) => {
  const bundle = await build({ entryPoints: ["e2e/work-location.fixture.tsx"], bundle: true, platform: "browser",
    format: "iife", write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' }, loader: { ".woff2": "dataurl", ".ttf": "dataurl" }, logLevel: "warning" });
  const rawCss = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"].map((file) => readFile(file, "utf8")))).join("\n");
  const { css } = await postcss([tailwind({ optimize: false })]).process(rawCss.replace(/^@import "@xterm.*;$/m, ""), { from: "app/globals.css" });
  const server = createServer((req, res) => {
    if (req.url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(css); }
    else if (req.url === "/fixture.js") { res.setHeader("Content-Type", "application/javascript"); res.end(bundle.outputFiles[0].contents); }
    else { res.setHeader("Content-Type", "text/html"); res.end('<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><body><div id="root"></div><script src="/fixture.js"></script></body></html>'); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined) });
  t.after(() => browser.close());
  for (const [width, theme] of [[1280, "light"], [320, "dark"]]) await t.test(`${width}px ${theme}`, async (t) => {
    const page = await browser.newPage({ viewport: { width, height: 760 }, colorScheme: theme, hasTouch: width === 320, reducedMotion: "reduce" });
    t.after(() => page.close());
    page.setDefaultTimeout(7000);
    const tasks = new Map([[feature.id, feature]]);
    const prs = new Map();
    const calls = [];
    const unexpected = [];
    const pageErrors = [];
    let githubSignedIn = false;
    let modelAuthorized = true;
    let newId;
    let initialStatus = 0;
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const actions = (name) => calls.filter((call) => call.action === name);
    await page.route("**/*", (route) => {
      const request = route.request();
      if (!request.url().startsWith(address)) return route.abort();
      const { pathname } = new URL(request.url());
      if (!pathname.startsWith("/api/")) return route.continue();
      if (pathname === "/api/cloud/servers") return route.fulfill({ json: { servers: [primary, secondary, disabled], revision: "one" } });
      if (pathname === "/api/cloud/worker") {
        const data = request.postDataJSON();
        assert.equal(request.method(), "POST");
        assert.equal(request.headers()["x-pi-cloud"], "status");
        calls.push(data);
        const task = tasks.get(data.id);
        const existingPR = prs.get(data.id);
        switch (data.action) {
          case "probe": return route.fulfill({ json: { installed: true, github: githubSignedIn,
            authorized: modelAuthorized, models: modelAuthorized ? [model] : [] } });
          case "list": return route.fulfill({ json: { tasks: data.serverId === primary.id ? [...tasks.values()] : [] } });
          case "start": {
            const next = { id: data.id, repo: data.repo, base: data.base, branch: data.branch ?? data.base, state: "starting", output: "", model: data.model };
            tasks.set(next.id, next);
            if (newId !== next.id) initialStatus = 0;
            newId = next.id;
            return actions("start").length === 1 ? route.fulfill({ status: 502, json: { error: "Start receipt unavailable" } }) : route.fulfill({ json: next });
          }
          case "status": {
            if (data.id === newId && ++initialStatus === 2) Object.assign(task, { state: "completed", output: "Task completed" });
            return route.fulfill({ json: task });
          }
          case "send": {
            if (actions("send").length === 1) return route.fulfill({ status: 502, json: { error: "Follow-up receipt unavailable" } });
            Object.assign(task, { state: "running", output: "Follow-up running" });
            return route.fulfill({ json: task });
          }
          case "stop": {
            Object.assign(task, { state: "stopped", output: "Follow-up stopped" });
            return route.fulfill({ json: task });
          }
          case "diff": return route.fulfill({ json: { diff: "--- a/example.txt\n+++ b/example.txt\n+reviewed", head: sha("a"), reviewId: "fixture-review" } });
          case "prStatus":
            assert.ok(!["starting", "running"].includes(task.state), "GitHub status must wait until the task is idle");
            return route.fulfill({ json: existingPR ?? { state: "none" } });
          case "pr": {
            const pr = prRecord(data.id === featureId ? 456 : 123, sha("b"), task.repo);
            prs.set(task.id, pr);
            return route.fulfill({ json: pr });
          }
          case "merge": {
            assert.equal(data.number, existingPR.number);
            assert.equal(data.expectedHead, existingPR.head);
            assert.equal(existingPR.state, "open");
            existingPR.state = "merged";
            return route.fulfill({ json: existingPR });
          }
        }
      }
      // Task details list their deliveries (P1): an empty, online listing and
      // accepted sync/remember posts. Anything else under /api/cloud stays unexpected.
      if (pathname === "/api/cloud/deliveries") {
        if (request.method() === "POST") return route.fulfill({ json: { ok: true } });
        const query = new URL(request.url()).searchParams;
        return route.fulfill({ json: query.has("taskId") ? { deliveries: [], syncing: false, offline: false } : { tasks: [] } });
      }
      if (pathname.startsWith("/api/cloud/") || pathname.startsWith("/api/agent/") && request.method() === "POST") unexpected.push(pathname);
      if (/\/events$/.test(pathname)) return route.fulfill({ contentType: "text/event-stream", body: "event: close\ndata: {}\n\n" });
      return route.fulfill({ json: { sessions: [], modelList: [], ids: [] } });
    });
    const local = page.locator(".chat-input-textarea:visible");
    const panel = page.getByRole("region", { name: "Cloud Worker" });
    const enter = async () => {
      await page.locator("#fixture-worker-panel").evaluate(button => button.click());
      await panel.waitFor();
    };
    const choose = async (name, option) => {
      await panel.getByRole("combobox", { name }).click();
      await page.getByRole("option", { name: option }).click();
    };
    const click = (name) => panel.getByRole("button", { name, exact: true }).click();
    const fill = (name, value) => panel.getByRole("textbox", { name, exact: true }).fill(value);
    const alert = (value) => panel.getByRole("alert").filter({ hasText: value }).waitFor().catch(async (error) => {
      throw new Error(`${error.message}\nWorker UI:\n${await panel.innerText()}\nPage errors: ${pageErrors.join("; ")}; recent Worker calls: ${JSON.stringify(calls.slice(-3))}`);
    });
    const writeCalls = () => calls.filter(({ action }) => ["start", "send", "stop", "pr", "merge"].includes(action));
    await page.goto(address);
    await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
    await local.fill("Local draft stays local");
    assert.deepEqual(calls, []);
    await enter();
    assert.equal(await local.count(), 0);
    await panel.getByRole("combobox", { name: "SSH server" }).click();
    assert.equal(await page.getByRole("option", { name: disabled.name }).count(), 0);
    await page.getByRole("option", { name: secondary.name }).click();
    await panel.getByText("No saved tasks on this server.").waitFor();
    assert.equal(actions("list").at(-1).serverId, secondary.id);
    await choose("SSH server", primary.name);
    await panel.getByText(/You can use public repositories/).waitFor();
    assert.ok(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
    await click("Manage servers");
    assert.equal(await page.locator("#fixture-settings").textContent(), "servers");
    await click("Back to project chat");
    await local.waitFor();
    assert.equal(await local.inputValue(), "Local draft stays local");
    await enter();
    await panel.getByText(/You can use public repositories/).waitFor();
    await fill("GitHub repository (owner/repo)", repo);
    await fill("Base branch", "main");
    // Exercise a legacy checkout on its base, not the form's generated P3 branch.
    const branchField = "New working branch (optional)";
    assert.match(await panel.getByRole("textbox", { name: branchField }).inputValue(), /^pi\/\d{4}-\d{2}-\d{2}-[a-f0-9]{4}$/);
    await fill(branchField, "");
    await choose("Worker model", model);
    await fill("Task prompt", "/merge");
    await click("Start task");
    await alert("Merge was not sent to the agent");
    assert.deepEqual(writeCalls(), []);
    await fill("Task prompt", "  Make the fixture edit.\n");
    await click("Start task");
    await alert("Start receipt unavailable");
    await click("Start task");
    await panel.getByText("Task completed", { exact: true }).waitFor();
    assert.deepEqual(actions("start"), Array(2).fill({ serverId: primary.id, action: "start", id: newId, repo, base: "main", model, prompt: "  Make the fixture edit.\n" }));
    assert.match(newId, /^[\da-f-]{36}$/);
    assert.ok(actions("status").length >= 2, "a starting task is polled to completion");
    assert.deepEqual(writeCalls().map((call) => call.action), ["start", "start"]);

    await fill("Follow-up prompt", "合并 PR #123");
    await click("Send follow-up");
    await alert("Merge was not sent to the agent");
    assert.deepEqual(actions("send"), []);
    await fill("Follow-up prompt", "  Explain the change.\n");
    await click("Send follow-up");
    await alert("Follow-up receipt unavailable");
    await click("Send follow-up");
    await panel.getByText("Follow-up running", { exact: true }).waitFor();
    assert.deepEqual(actions("send"), Array(2).fill({ serverId: primary.id, action: "send", id: newId, prompt: "  Explain the change.\n", requestId: actions("send")[0].requestId }));
    assert.match(actions("send")[0].requestId, /^[\da-f-]{36}$/);
    await click("Stop task");
    await panel.getByText("Follow-up stopped", { exact: true }).waitFor();
    assert.deepEqual(actions("stop"), [{ serverId: primary.id, action: "stop", id: newId }]);
    await click("Load Diff");
    await panel.locator("pre.worker-task-diff").filter({ hasText: "+reviewed" }).waitFor();
    assert.equal(await panel.getByRole("button", { name: "Push branch & create PR" }).count(), 0);
    assert.deepEqual(actions("pr"), []);
    githubSignedIn = true;
    await click("Recheck Worker");
    await fill("PR title", "Review fixture edit");
    assert.equal(await panel.getByRole("button", { name: "Push branch & create PR" }).isDisabled(), true);
    await fill("New branch for PR", "worker/fixture");
    await fill("PR description (optional)", "Example description");
    await click("Push branch & create PR");
    await panel.getByRole("link", { name: "PR #123" }).waitFor();
    assert.deepEqual(actions("pr"), [{ serverId: primary.id, action: "pr", id: newId, title: "Review fixture edit", body: "Example description",
      branch: "worker/fixture", expectedHead: sha("a"), reviewId: "fixture-review" }]);
    for (const value of ["合并 PR #456", "/merge now", "please merge PR #123 with these changes"]) {
      await fill("Follow-up prompt", value);
      await click("Send follow-up");
      await alert("Merge was not sent to the agent");
    }
    assert.equal(actions("send").length, 2);
    assert.deepEqual(actions("merge"), []);
    prs.get(newId).head = sha("c");
    await fill("Follow-up prompt", "/merge");
    await click("Send follow-up");
    await alert("Nothing was merged");
    assert.deepEqual(actions("merge"), []);
    await click("Send follow-up");
    await panel.getByText("Merged", { exact: true }).waitFor();
    assert.deepEqual(actions("merge"), [{ serverId: primary.id, action: "merge", id: newId, number: 123, expectedHead: sha("c") }]);

    modelAuthorized = false;
    await page.reload();
    await enter();
    await panel.getByText("Worker GitHub CLI signed in").waitFor();
    await panel.getByText(/Authorize the Worker model/).waitFor();
    await choose("Tasks on this server", /existing-feature/);
    await panel.getByText("Restored feature output", { exact: true }).waitFor();
    await fill("Follow-up prompt", "Model authorization is required to continue.");
    assert.equal(await panel.getByRole("button", { name: "Send follow-up" }).isDisabled(), true);
    await click("Load Diff");
    await fill("PR title", "Publish existing feature");
    assert.equal(await panel.getByRole("textbox", { name: "New branch for PR" }).count(), 0);
    await click("Push branch & create PR");
    assert.deepEqual(actions("pr").at(-1), { serverId: primary.id, action: "pr", id: featureId, title: "Publish existing feature",
      expectedHead: sha("a"), reviewId: "fixture-review" });
    await click("Merge PR #456");
    await panel.getByText("Merged", { exact: true }).waitFor();
    assert.deepEqual(actions("merge").at(-1), { serverId: primary.id, action: "merge", id: featureId, number: 456, expectedHead: sha("b") });

    modelAuthorized = true;
    await choose("Tasks on this server", "New Worker task");
    await click("Recheck Worker");
    await fill("GitHub repository (owner/repo)", repo);
    await fill("Base branch", "main");
    await fill("New working branch (optional)", "worker/optional");
    await choose("Worker model", model);
    await fill("Task prompt", "Make another fixture edit.");
    await click("Start task");
    await panel.getByText("Task completed", { exact: true }).waitFor();
    assert.deepEqual(actions("start").at(-1), { serverId: primary.id, action: "start", id: newId, repo, base: "main",
      branch: "worker/optional", model, prompt: "Make another fixture edit." });
    assert.notEqual(actions("start")[0].id, newId);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(pageErrors, []);
  });
});
