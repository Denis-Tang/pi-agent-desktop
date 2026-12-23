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
    const terminal = { log: [], text: "", offset: undefined };
    terminal.stop = openTerminalStream(id, {
      offset: () => terminal.offset,
      onOpen: () => terminal.log.push("open"),
      onEvent: (event) => { if (event.type === "output") { terminal.offset = event.offset; terminal.text = (event.reset ? "" : terminal.text) + event.data; } terminal.log.push(event.type); },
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
  const [old, next] = FakeSource.all;
  assert.deepEqual(next.asked, ["a:42", "b"]);
  // The old stream serves a until the new one is there, then what both had comes once.
  old.send({ id: "a", type: "output", data: "yz", offset: 44 });
  next.open();
  assert.deepEqual(live(), [next]);
  next.send({ id: "a", type: "output", data: "yz!", offset: 45, reset: false });
  assert.equal(a.text, "xyz!");
  assert.equal(a.log.filter((entry) => entry === "open").length, 1, "a never saw the change");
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
  t.mock.timers.tick(0);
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

test("a terminal added while a stream is opening waits for the one that carries it", (t) => {
  const start = setup(t);
  const a = start("a");
  t.mock.timers.tick(0);
  const b = start("b");
  FakeSource.all[0].open();
  assert.deepEqual(b.log, []);
  t.mock.timers.tick(0);
  FakeSource.all[1].open();
  assert.deepEqual(b.log, ["open"]);
  a.stop(); b.stop();
  assert.equal(live().length, 0);
});

test("a reset only wipes the terminal when output is really gone", (t) => {
  const start = setup(t);
  const a = start("a");
  t.mock.timers.tick(0);
  live()[0].open();
  live()[0].send({ id: "a", type: "output", data: "abc", offset: 3, reset: true });
  live()[0].send({ id: "a", type: "output", data: "bcd", offset: 4, reset: true });
  assert.equal(a.text, "abcd");
  live()[0].send({ id: "a", type: "output", data: "xyz", offset: 100, reset: true });
  assert.equal(a.text, "xyz");
  a.stop();
});

test("a server that cannot be reached is retried once a second, not in a loop", (t) => {
  const start = setup(t);
  const a = start("a");
  t.mock.timers.tick(0);
  live()[0].onerror({});
  t.mock.timers.tick(999);
  assert.equal(FakeSource.all.length, 1);
  t.mock.timers.tick(1);
  assert.equal(FakeSource.all.length, 2);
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
