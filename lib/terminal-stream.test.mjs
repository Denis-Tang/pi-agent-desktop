import assert from "node:assert/strict";
import test from "node:test";
import { openTerminalStream } from "./terminal-stream.ts";

class FakeSource {
  static all = [];
  readyState = 0;
  constructor(url) { this.url = url; FakeSource.all.push(this); }
  get asked() { return new URL(this.url, "http://localhost").searchParams.getAll("t"); }
  close() { this.readyState = 2; }
  open() { this.readyState = 1; this.onopen?.({}); }
  send(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}
const live = () => FakeSource.all.filter((source) => source.readyState !== 2);

function setup(t) {
  FakeSource.all = [];
  const previous = globalThis.EventSource;
  globalThis.EventSource = FakeSource;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => { globalThis.EventSource = previous; });
  return (id) => {
    const terminal = { log: [], offset: undefined };
    terminal.stop = openTerminalStream(id, {
      offset: () => terminal.offset,
      onOpen: () => terminal.log.push("open"),
      onEvent: (event) => { if (event.type === "output") terminal.offset = event.offset; terminal.log.push(event.type); },
      onError: (fatal) => terminal.log.push(fatal ? "failed" : "waiting"),
    });
    return terminal;
  };
}

test("terminals opened together share one stream, and each hears only its own events", (t) => {
  const start = setup(t);
  const a = start("a");
  const b = start("b");
  t.mock.timers.tick(0);
  assert.equal(FakeSource.all.length, 1);
  assert.deepEqual(live()[0].asked, ["a", "b"]);
  live()[0].open();
  live()[0].send({ id: "b", type: "output", data: "x", offset: 7 });
  assert.deepEqual(a.log, ["open"]);
  assert.deepEqual(b.log, ["open", "output"]);
  a.stop(); b.stop();
  assert.equal(live().length, 0, "the last one closes it without waiting for a timer");
});

test("opening another terminal resumes the first from its offset without a new open", (t) => {
  const start = setup(t);
  const a = start("a");
  t.mock.timers.tick(0);
  live()[0].open();
  live()[0].send({ id: "a", type: "output", data: "x", offset: 42 });
  const b = start("b");
  t.mock.timers.tick(0);
  assert.equal(live().length, 1);
  assert.deepEqual(live()[0].asked, ["a:42", "b"]);
  live()[0].open();
  assert.deepEqual(a.log, ["open", "output"], "it kept its focus and its input");
  assert.deepEqual(b.log, ["open"]);
  a.stop(); b.stop();
});

test("a dropped stream reconnects with the current offsets; a refused one waits for the user", (t) => {
  const start = setup(t);
  const a = start("a");
  t.mock.timers.tick(0);
  live()[0].open();
  live()[0].send({ id: "a", type: "output", data: "x", offset: 5 });
  live()[0].readyState = 0;
  live()[0].onerror({});
  assert.equal(a.log.at(-1), "waiting");
  assert.equal(live().length, 0);
  t.mock.timers.tick(1_000);
  assert.deepEqual(live()[0].asked, ["a:5"]);
  live()[0].open();
  assert.equal(a.log.at(-1), "open");
  const refused = live()[0];
  refused.readyState = 2;
  refused.onerror({});
  assert.equal(a.log.at(-1), "failed");
  t.mock.timers.tick(60_000);
  assert.equal(live().length, 0);
  a.stop();
});

test("an ended or missing terminal leaves the stream to the others", (t) => {
  const start = setup(t);
  const [a, b, c] = ["a", "b", "c"].map(start);
  t.mock.timers.tick(0);
  live()[0].open();
  live()[0].send({ id: "a", type: "exit", exitCode: 0 });
  live()[0].send({ id: "b", type: "missing" });
  a.stop(); b.stop();
  t.mock.timers.tick(10_000);
  assert.equal(FakeSource.all.length, 1, "nothing to reopen for");
  assert.equal(a.log.at(-1), "exit");
  assert.equal(b.log.at(-1), "failed");
  live()[0].send({ id: "c", type: "closed" });
  assert.equal(c.log.at(-1), "closed");
  assert.equal(live().length, 0);
});
