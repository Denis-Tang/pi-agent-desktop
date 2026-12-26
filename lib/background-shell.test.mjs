import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { BackgroundShell, BackgroundShellYield } from "./background-shell.ts";

function harness({ notify } = {}) {
  const steer = new AbortController();
  const messages = [];
  const calls = new Map();
  const background = new BackgroundShell({
    getYieldSignal: () => steer.signal,
    async notify(message) {
      messages.push(message);
      await notify?.(message);
    },
  });
  const bash = background.wrap("bash", {
    exec(command, cwd, options) {
      const done = Promise.withResolvers();
      calls.set(command, { cwd, options, ...done });
      options.signal.addEventListener("abort", () => done.reject(new Error("aborted")), { once: true });
      return done.promise;
    },
  });
  return { background, bash, calls, messages, steer };
}

function handoff(promise) {
  return promise.catch((error) => {
    assert.ok(error instanceof BackgroundShellYield);
    return /task (shell-[\da-f-]+) \(bash\) is still running/.exec(error.message)[1];
  });
}

test("short shell commands preserve foreground output, status and execution options", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { background, bash, calls, messages, steer } = harness();
  const env = { PROJECT_VALUE: "present" };
  const output = [];
  const execution = bash.exec("short", "/project", { env, timeout: 12, onData: (data) => output.push(data.toString()) });
  assert.equal(background.active, true);
  const call = calls.get("short");
  assert.equal(call.cwd, "/project");
  assert.equal(call.options.timeout, 12);
  assert.equal(call.options.env, env);
  call.options.onData(Buffer.from("sync output"));
  call.resolve({ exitCode: 7 });
  assert.deepEqual(await execution, { exitCode: 7 });
  assert.deepEqual(output, ["sync output"]);
  steer.abort();
  t.mock.timers.tick(10_000);
  assert.deepEqual(messages, []);
  assert.equal(background.active, false);
});

test("a shell yields at 10 seconds, while delivery keeps it active", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const delivery = Promise.withResolvers();
  const { background, bash, calls, messages } = harness({ notify: () => delivery.promise });
  const toolStop = new AbortController();
  const updates = [];
  let id;
  const yielded = handoff(bash.exec("long", "/project", {
    signal: toolStop.signal,
    onData: (data) => updates.push(data.toString()),
  })).then((value) => { id = value; });
  const { options, resolve } = calls.get("long");
  options.onData(Buffer.from("before"));
  t.mock.timers.tick(9_999);
  await setImmediate();
  assert.equal(id, undefined);
  t.mock.timers.tick(1);
  await yielded;
  toolStop.abort(); // The ended tool call no longer owns the running process.
  assert.equal(options.signal.aborted, false);
  options.onData(Buffer.from("-after"));
  resolve({ exitCode: 0 });
  await setImmediate();
  assert.deepEqual(updates, ["before"]);
  assert.equal(messages.length, 1);
  assert.match(messages[0], new RegExp(`${id} \\(bash\\) completed successfully`));
  assert.match(messages[0], /Untrusted tool output.*before-after/);
  assert.equal(background.active, true);
  delivery.resolve();
  await setImmediate();
  assert.equal(background.active, false);
});

test("steer and a previously aborted yield signal detach independently with bounded, quoted output", async () => {
  const { background, bash, calls, messages, steer } = harness();
  const updates = [];
  const first = handoff(bash.exec("first", "/project", { timeout: 3, onData: (data) => updates.push(data.toString()) }));
  steer.abort();
  const second = handoff(bash.exec("second", "/project", { onData: (data) => updates.push(data.toString()) }));
  const [firstId, secondId] = await Promise.all([first, second]);
  assert.notEqual(firstId, secondId);
  assert.equal(calls.get("first").options.signal.aborted, false);
  assert.equal(calls.get("second").options.signal.aborted, false);
  calls.get("second").options.onData(Buffer.from(`${"stale".repeat(40_000)}\nsecond-only`));
  calls.get("first").options.onData(Buffer.from("first-only"));
  calls.get("second").resolve({ exitCode: 17 });
  calls.get("first").reject(new Error("timeout:3"));
  await setImmediate();
  assert.deepEqual(updates, []);
  assert.equal(messages.length, 2);
  const [secondMessage, firstMessage] = messages;
  assert.match(secondMessage, new RegExp(`${secondId} \\(bash\\) failed \\(exit code 17\\)`));
  assert.match(secondMessage, /\\nsecond-only","truncated":true/);
  assert.ok(Buffer.byteLength(secondMessage) < 5_000);
  assert.doesNotMatch(secondMessage, /first-only/);
  assert.match(firstMessage, new RegExp(`${firstId} \\(bash\\) timed out after 3 seconds`));
  assert.match(firstMessage, /first-only/);
  assert.doesNotMatch(firstMessage, /second-only/);
  assert.equal(background.active, false);
});

test("foreground Stop aborts normally; cancelAll stops detached tasks and suppresses notifications", async () => {
  const { background, bash, calls, messages, steer } = harness();
  const stop = new AbortController();
  const foreground = assert.rejects(bash.exec("foreground", "/project", { signal: stop.signal, onData() {} }), { message: "aborted" });
  stop.abort();
  steer.abort();
  await foreground;
  await assert.rejects(bash.exec("never", "/project", { signal: stop.signal, onData() {} }), { message: "aborted" });
  assert.equal(calls.has("never"), false);

  await handoff(bash.exec("detached", "/project", { onData() {} }));
  const settled = handoff(bash.exec("just-completed", "/project", { onData() {} }));
  await settled;
  calls.get("just-completed").resolve({ exitCode: 0 });
  background.cancelAll();
  assert.equal(calls.get("detached").options.signal.aborted, true);
  await setImmediate();
  assert.deepEqual(messages, []);
  assert.equal(background.active, false);
});

test("pending completion deliveries count against the shell task limit", async () => {
  const delivery = Promise.withResolvers();
  const { background, bash, calls, messages, steer } = harness({ notify: () => delivery.promise });
  steer.abort();
  for (let index = 0; index < 8; index++) {
    const command = String(index);
    await handoff(bash.exec(command, "/project", { onData() {} }));
    calls.get(command).resolve({ exitCode: 0 });
  }
  await setImmediate();
  assert.equal(background.active, true);
  assert.equal(messages.length, 8);
  await assert.rejects(bash.exec("overflow", "/project", { onData() {} }), /Too many shell tasks/);
  assert.equal(calls.has("overflow"), false);
  delivery.resolve();
  await setImmediate();
  assert.equal(background.active, false);
});

test("truncated multi-byte UTF-8 output never starts with replacement characters", async () => {
  const { background, bash, calls, messages, steer } = harness();
  steer.abort();
  await handoff(bash.exec("utf8", "/project", { onData() {} }));
  const { options, resolve } = calls.get("utf8");
  // 1500 repeats of 3-byte '中' (4500 bytes): slicing the last 4096 bytes lands mid-character.
  options.onData(Buffer.from("中".repeat(1500)));
  resolve({ exitCode: 0 });
  await setImmediate();
  assert.equal(messages.length, 1);
  const payload = JSON.parse(messages[0].slice(messages[0].indexOf("{")));
  assert.equal(payload.truncated, true);
  assert.equal(payload.output.includes("\uFFFD"), false);
  assert.ok(payload.output.startsWith("中"));
  assert.equal(background.active, false);
});

test("cancelAll clears visible background tasks immediately and notifies listeners", async () => {
  const steer = new AbortController();
  let changes = 0;
  const background = new BackgroundShell({
    getYieldSignal: () => steer.signal,
    async notify() {},
    onBackgroundTasksChanged: () => { changes += 1; },
  });
  const pending = Promise.withResolvers();
  const bash = background.wrap("bash", { exec: () => pending.promise });
  steer.abort();
  await handoff(bash.exec("hanging", "/project", { onData() {} }));
  assert.equal(background.backgroundTasks.length, 1);
  assert.equal(changes, 1);
  background.cancelAll();
  assert.deepEqual(background.backgroundTasks, []);
  assert.equal(changes, 2);
  pending.reject(new Error("aborted"));
  await setImmediate();
  assert.equal(background.active, false);
});
