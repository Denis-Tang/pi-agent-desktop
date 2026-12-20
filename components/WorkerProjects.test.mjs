import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { createElement: h } = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { WorkerStartForm } = await jiti.import("./WorkerTaskPanel");
const { WorkerSessionBar, finishFields } = await jiti.import("./WorkerSessionBar");
const { canDeleteProject, validProjectEdit } = await jiti.import("./WorkerProjects");
const { requestWorker } = await jiti.import("./worker-task-client");
const serverId = "10000000-0000-4000-8000-000000000001";
const id = "20000000-0000-4000-8000-000000000002";
const repo = "studio/gallery";
const worker = { serverId, taskId: id, repo, serverName: "Lab", projectsCapable: true, state: "completed", branch: "fix/export" };
const render = (component, props) => renderToStaticMarkup(h(I18nProvider, null, h(component, props)));
const form = resumeBranch => render(WorkerStartForm, {
  repoHint: repo, serverId, resumeBranch, models: [], tr: key => key, action: {},
});

test("project + starts from main on an editable, generated working branch", () => {
  const html = form();
  assert.match(html, /value="studio\/gallery"/);
  assert.match(html, /value="main"/);
  assert.match(html, /value="pi\/\d{4}-\d{2}-\d{2}-[a-f0-9]{4}"/);
});

test("resume checks out the existing branch as base without creating a new branch off main", () => {
  const html = form(worker.branch);
  assert.match(html, /workerTask.base<input[^>]*value="fix\/export"/);
  assert.match(html, /workerTask.branch<input[^>]*value=""/);
});

test("only an explicit discard after dirty or unpushed sends force", async t => {
  const sent = [];
  let blocked;
  t.mock.method(globalThis, "fetch", async (_, options) => {
    const body = JSON.parse(options.body);
    sent.push(body);
    return Response.json(body.force ? { id, finished: true } : { id, blocked });
  });
  for (blocked of ["running", "dirty", "unpushed"]) {
    const send = reason => requestWorker(serverId, "finish", finishFields(id, reason), new AbortController().signal);
    const result = await send();
    assert.deepEqual(sent.at(-1), { serverId, action: "finish", id });
    assert.equal(result.blocked, blocked);
    if (blocked === "running") assert.deepEqual(finishFields(id, blocked), { id });
    else {
      assert.equal((await send(result.blocked)).finished, true);
      assert.equal(sent.at(-1).force, true);
    }
  }
});

test("deletion requires an exact full name, including case", () => {
  for (const name of ["", "gallery", "Studio/gallery", repo + " "]) assert.equal(canDeleteProject(repo, name), false);
  assert.ok(canDeleteProject(repo, repo));
});

test("empty removes a script, invalid text and oversized UTF-8 are rejected", () => {
  for (const text of ["", "npm ci", "é".repeat(8192)]) assert.ok(validProjectEdit(text));
  for (const text of ["  ", "a\0b", "é".repeat(8193)]) assert.equal(validProjectEdit(text), false);
});

test("ordinary remote folders and scratch chats never offer repository or checkout deletion controls", () => {
  for (const owner of ["pi-workspace", "pi-scratch"]) {
    const repo = `${owner}/e7f2b330-0a11-4ce5-a34d-2c892f37176f`;
    const bar = offline => render(WorkerSessionBar, { worker: { ...worker, repo, offline } });
    assert.equal(bar(false), "");
    assert.doesNotMatch(bar(true), /e7f2b330|Finish work|Changes and PR/);
    assert.match(bar(true), /worker-session-bar/);
  }
});

test("the bar separates version, preparation and finished states", () => {
  const bar = extra => render(WorkerSessionBar, { worker: { ...worker, ...extra } });
  assert.doesNotMatch(bar({ projectsCapable: false }), /Finish work/);
  assert.match(bar({ projectsCapable: false }), /0\.4\.0/);
  assert.match(bar({ setup: { state: "running" } }), /Preparing environment/);
  for (const state of ["stopped", "interrupted"]) assert.match(bar({ setup: { state } }), /next turn/);
  assert.match(bar({ setup: { state: "failed", phase: "project" } }), /project script/);
  assert.match(bar({ finished: true }), /New session on this branch/);
  assert.doesNotMatch(bar({ finished: true }), /Finish work|Changes and PR/);
});

test("a finished session keeps deliveries accessible and replaces the open changes panel with an end notice", async () => {
  const { WorkerSessionDetail } = await jiti.import("./WorkerTaskDetail");
  const props = { worker: { ...worker, finished: true } };
  const changes = render(WorkerSessionDetail, { ...props, section: "changes" });
  assert.match(changes, /This work has ended/);
  assert.doesNotMatch(changes, /worker-task-review|cloud-deliveries/);
  assert.match(render(WorkerSessionDetail, { ...props, section: "deliveries" }), /cloud-deliveries/);
});
