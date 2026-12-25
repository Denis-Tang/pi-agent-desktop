import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { createElement: h } = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { workerSessionId, isWorkerProjectCwdHint } = await jiti.import("@/lib/worker-chat");
const { WorkerTaskPanel, startedWorkerSession } = await jiti.import("./WorkerTaskPanel.tsx");
const { WorkLocationChoices } = await jiti.import("./ComposerWorkLocationChoices.tsx");
const { WorkerSessionDetail } = await jiti.import("./WorkerTaskDetail.tsx");
const render = (component, props) => renderToStaticMarkup(h(I18nProvider, null, h(component, props)));
const worker = {
  serverId: "6ba7b810-9dad-41d1-80b4-00c04fd430c8", taskId: "0f8fad5b-d9cb-469f-a165-70867728950e",
  serverName: "Lab", repo: "owner/repo", branch: "feature", base: "main", model: "provider/model",
  state: "running", offline: false,
};

test("the location menu renders local and the enabled devices, distinguished by transport", () => {
  const servers = [{ id: "a", name: "USB fixture", enabled: true, transport: "usb" },
    { id: "b", name: "Network fixture", enabled: false }];
  const menu = () => render(WorkLocationChoices, { picker: { catalog: { servers } }, selected: null });
  const single = menu();
  assert.equal(single.match(/<button /g)?.length, 2);
  assert.equal(single.match(/<small>/g)?.length, 2);
  assert.match(single, /Local/);
  assert.match(single, /Remote USB[\s\S]*USB fixture/);
  assert.doesNotMatch(single, /Network fixture|Worker|Debian|remote folder|aria-haspopup/);
  servers[1].enabled = true;
  const multi = menu();
  assert.equal(multi.match(/<button /g)?.length, 3);
  assert.match(multi, /Network server[\s\S]*Network fixture/);
  assert.doesNotMatch(multi, /aria-haspopup/);
});

test("a started Worker task supplies the chat with a desktop id and a project placeholder", () => {
  const { taskId, serverId, serverName, repo, branch, base, model, state } = worker;
  const task = { id: taskId, repo, branch, base, model, state, output: "private output" };
  const session = startedWorkerSession(serverId, serverName, task, "Review\nchanges", "0.3.0");
  assert.equal(session.id, workerSessionId(worker));
  assert.equal(session.source, "worker");
  assert.equal(session.transient, true);
  assert.ok(isWorkerProjectCwdHint(session.cwd));
  assert.equal(session.firstMessage, "Review changes");
  assert.deepEqual(session.worker, { ...worker, streamingCapable: false });
  assert.equal(startedWorkerSession(serverId, serverName, task, "test", "0.7.0").worker.streamingCapable, true);
  assert.equal(startedWorkerSession(serverId, serverName, task, "test", "0.2.0").worker.workerOutdated, true);
});

test("an outdated session opens the selected task on the right P1 server", () => {
  const servers = [{ id: "other", name: "Other", enabled: true }, { id: worker.serverId, name: "Lab", enabled: true }];
  const html = render(WorkerTaskPanel, { worker: { ...worker, workerOutdated: true }, picker: { catalog: { servers }, cwd: "" } });
  assert.match(html, /Lab/);
  assert.match(html, /owner\/repo/);
  assert.match(html, /0f8fad5b/);
  assert.doesNotMatch(html, /Back to project chat|返回项目会话|返回專案對話/);
  const form = render(WorkerTaskPanel, { onBack: () => {}, picker: { catalog: { servers }, cwd: "" } });
  assert.match(form, /Back to project chat|返回项目会话|返回專案對話/);
});

test("chat detail displays session state, no P1 follow-up, refresh or stop controls", () => {
  const changes = render(WorkerSessionDetail, { section: "changes", worker });
  assert.match(changes, /data-state="running"/);
  assert.match(changes, /worker-task-review/);
  assert.doesNotMatch(changes, /textarea|cloud-deliveries|worker-task-danger|Refresh status|刷新任务状态/);
  const deliveries = render(WorkerSessionDetail, { section: "deliveries", worker });
  assert.match(deliveries, /cloud-deliveries/);
  assert.doesNotMatch(deliveries, /textarea|worker-task-review|worker-task-danger/);
  const offline = render(WorkerSessionDetail, { section: "changes", worker: { ...worker, offline: true } });
  assert.doesNotMatch(offline, /<button|textarea|worker-task-review/);
});

test("starting selects the temporary row before the catalogue catches up", () => {
  const shell = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");
  const callback = shell.split("onWorkerSessionCreated={")[1].split("}}")[0] + "}";
  const session = startedWorkerSession(worker.serverId, worker.serverName, { ...worker, id: worker.taskId }, "Review");
  const calls = [];
  const activeNewSessionDraftKeyRef = { current: "new:one:/project" };
  const start = runInNewContext(callback, {
    newSessionDraftKey: activeNewSessionDraftKeyRef.current, activeNewSessionDraftKeyRef,
    sessionCatalog: [{ worker, cwd: "/known-project" }],
    setRefreshKey() {},
    handleSelectSession: row => calls.push([row.id, row.cwd, row.transient]),
    hydrateSelectedSession: id => calls.push(id),
  });
  start(session);
  assert.deepEqual(calls, [[session.id, "/known-project", true], session.id]);
  calls.length = 0;
  activeNewSessionDraftKeyRef.current = "new:two:/project";
  start(session);
  assert.deepEqual(calls, [], "a late start must not replace or hydrate over the newer draft");
});
