import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { subscribeAppEvents } from "./app-event-stream.ts";

class FakeSource {
  static all = [];
  readyState = 0;
  constructor(url) { this.url = url; FakeSource.all.push(this); }
  close() { this.readyState = 2; }
  open() { this.readyState = 1; this.onopen?.({}); }
  send(data) { this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) }); }
}
const live = () => FakeSource.all.filter((source) => source.readyState !== 2);

function browser(t) {
  FakeSource.all = [];
  const previous = { EventSource: globalThis.EventSource, document: globalThis.document, window: globalThis.window };
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  Object.assign(globalThis, { EventSource: FakeSource, document, window: new EventTarget() });
  t.after(() => Object.assign(globalThis, previous));
  return document;
}

test("every subscriber shares one stream, and a late one gets the current state", (t) => {
  browser(t);
  const first = [];
  const late = [];
  const offFirst = subscribeAppEvents({ onFrame: (frame) => first.push(frame.type) });
  live()[0].open();
  live()[0].send({ type: "running", runningSessionIds: ["a"] });
  live()[0].send({ type: "scheduler_owner", owner: true });
  live()[0].send({ type: "task_changed", taskId: "t" });
  live()[0].send("not json");
  const offLate = subscribeAppEvents({ onFrame: (frame) => late.push(frame.type) });
  assert.equal(FakeSource.all.length, 1);
  assert.deepEqual(first, ["running", "scheduler_owner", "task_changed"]);
  assert.deepEqual(late, ["running", "scheduler_owner"], "past events are not replayed, states are");
  live()[0].send({ type: "task_changed", taskId: "t" });
  assert.equal(late.at(-1), "task_changed");
  offFirst();
  assert.equal(live().length, 1);
  offLate();
  assert.equal(live().length, 0, "the last subscriber closes the stream");
});

test("one failing subscriber does not starve the others", (t) => {
  browser(t);
  const seen = [];
  const offs = [
    subscribeAppEvents({ onFrame: () => { throw new Error("boom"); } }),
    subscribeAppEvents({ onFrame: (frame) => seen.push(frame.type) }),
  ];
  live()[0].send({ type: "running" });
  assert.deepEqual(seen, ["running"]);
  offs.forEach((off) => off());
});

test("it reconnects when the window shows again and after the browser gives up, and says so", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const document = browser(t);
  let opened = 0;
  const off = subscribeAppEvents({ onFrame: () => {}, onOpen: () => { opened += 1; } });
  live()[0].open();
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(FakeSource.all.length, 2);
  FakeSource.all[1].open();
  FakeSource.all[1].send({ type: "running" });
  assert.deepEqual(live(), [FakeSource.all[1]], "the old stream is closed once the new one delivers");
  assert.equal(opened, 2);
  const failed = live()[0];
  failed.readyState = 2;
  failed.onerror({});
  t.mock.timers.tick(1_500);
  assert.equal(FakeSource.all.length, 3);
  off();
  t.mock.timers.tick(60_000);
  assert.equal(live().length, 0);
});

test("a run that ends while the stream is replaced is announced once", (t) => {
  const document = browser(t);
  const seen = [];
  const off = subscribeAppEvents({ onFrame: (frame) => seen.push(frame.type === "running" ? "running" : `${frame.type}:${frame.runId}`) });
  const [old] = live();
  old.open();
  document.dispatchEvent(new Event("visibilitychange"));
  const next = FakeSource.all[1];
  old.send({ type: "run_finished", taskId: "t", runId: "1" });
  next.open();
  old.send({ type: "run_finished", taskId: "t", runId: "2" });
  next.send({ type: "running" });
  for (const runId of ["1", "2", "3"]) next.send({ type: "run_finished", taskId: "t", runId });
  assert.deepEqual(seen, ["run_finished:1", "run_finished:2", "running", "run_finished:3"]);
  off();
  assert.equal(live().length, 0);
});

// The browser gives this app about six connections; each EventSource keeps one for as
// long as it is open. e2e/page-open.mjs counts them in a real page. This one says no
// earlier: a new app-wide event belongs on lib/app-event-stream.ts.
test("only these files open an event stream", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const openers = ["app", "components", "hooks", "lib"].flatMap((folder) =>
    readdirSync(join(root, folder), { recursive: true })
      .map((name) => `${folder}/${String(name).replaceAll("\\", "/")}`)
      .filter((name) => /\.tsx?$/.test(name) && /new EventSource\(/.test(readFileSync(join(root, name), "utf8"))));
  assert.deepEqual(openers.sort(), [
    "components/FileViewer.tsx", // the file in front only
    "components/ModelsConfig.tsx", // while signing in to a provider
    "hooks/useAgentSession.ts", // the open session, and the side chat in front
    "lib/app-event-stream.ts",
    "lib/terminal-stream.ts",
  ]);
});
