import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const rpc = await jiti.import("./rpc-manager.ts");
const { AgentSessionWrapper, subscribeRunningSessions, getRunningRpcSessionIds } = rpc;

/**
 * Mimics the SDK's prompt contract: acknowledge preflight before the run,
 * emit `agent_end` while the post-run pipeline is active, and resolve the
 * prompt promise only after `agent_settled` clears the running state.
 */
function makeInner() {
  const listeners = new Set();
  const state = { active: false };
  const inner = {
    sessionId: "sid-1",
    sessionFile: join(tmpdir(), "sid-1.jsonl"),
    get isStreaming() { return state.active; },
    get isIdle() { return !state.active; },
    isCompacting: false,
    get isBashRunning() { return false; },
    sessionManager: { getCwd: tmpdir },
    agent: { state: {} },
    settingsManager: { getDefaultTools: () => [] },
    subscribe(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    dispose() { /* no-op */ },
    emit: (event) => { for (const l of listeners) l(event); },
    async prompt(_text, options) {
      if (state.active) {
        assert.equal(options.streamingBehavior, "steer");
        // Queue-time acceptance and resolution must not settle the joined run.
        options.preflightResult("queued");
        return;
      }
      inner.startRun(options);
      inner.finishJoinedRun();
    },
    startRun(options) {
      state.active = true;
      options?.preflightResult("started");
      inner.emit({ type: "agent_start" });
    },
    clearQueue: () => ({ steering: [], followUp: [] }),
    abort: async () => {
      inner.emit({ type: "agent_end", messages: [] });
      state.active = false;
      inner.emit({ type: "agent_settled" });
    },
    /** Finishes the run a steered submission joined. */
    finishJoinedRun() {
      inner.emit({ type: "agent_end", messages: [] });
      state.active = false;
      inner.emit({ type: "agent_settled" });
    },
  };
  return inner;
}

function startWrapperInRegistry(inner, options) {
  const wrapper = new AgentSessionWrapper(inner, options);
  wrapper.start();
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[inner.sessionId, wrapper]]);
  return {
    wrapper,
    dispose() {
      wrapper.destroy();
      globalThis.__piSessions = previous;
    },
  };
}

async function settle() {
  await new Promise((r) => setTimeout(r, 20));
}

test("stopping an idle detached shell clears background work in the running stream after exit", async (t) => {
  const { SessionToolWaits } = await jiti.import("./session-tool-waits.ts");
  const toolWaits = new SessionToolWaits();
  const guard = startWrapperInRegistry(makeInner(), { toolWaits });
  t.after(guard.dispose);
  const frames = [];
  t.after(subscribeRunningSessions(() => frames.push(rpc.getBackgroundWorkSessionIds())));
  const exit = Promise.withResolvers();
  const shell = toolWaits.shell.wrap("bash", { exec: () => exit.promise });
  const running = shell.exec("slow", tmpdir(), { onData() {} });
  toolWaits.setSteering(true);
  await assert.rejects(running, /Background shell task/);
  assert.deepEqual(frames.at(-1), ["sid-1"]);
  await guard.wrapper.send({ type: "abort" });
  exit.resolve({ exitCode: null });
  await new Promise(setImmediate);
  assert.deepEqual(rpc.getBackgroundWorkSessionIds(), []);
  assert.deepEqual(frames.at(-1), []);
});

test("activity tracks individual shells on one session without streaming command arguments or output", async t => {
  const { SessionToolWaits } = await jiti.import("./session-tool-waits.ts");
  const toolWaits = new SessionToolWaits();
  const inner = makeInner();
  const delivered = [];
  inner.sendCustomMessage = async message => { delivered.push(message); };
  const guard = startWrapperInRegistry(inner, { toolWaits });
  t.after(guard.dispose);
  const frames = [];
  t.after(subscribeRunningSessions(() => frames.push(rpc.getBackgroundActivity())));
  const exits = [];
  const shell = toolWaits.shell.wrap("bash", { exec(command, cwd, { signal, onData }) {
    const exit = Promise.withResolvers();
    exits.push({ signal, exit });
    onData(Buffer.from("private output"));
    signal.addEventListener("abort", () => exit.reject(new Error("aborted")));
    return exit.promise;
  } });
  toolWaits.setSteering(true);
  for (const arg of ["one", "two"]) {
    await assert.rejects(shell.exec(`node private-${arg}`, tmpdir(), { onData() {} }), /Background shell task/);
  }
  const live = () => frames.at(-1).filter(row => row.kind === "shell" && row.status === "running");
  const [first, second] = live();
  assert.equal(live().length, 2);
  assert.equal(rpc.activityDetail(first.id).output, "private output");
  assert.equal(await rpc.stopActivity(first.id), true);
  await settle();
  assert.deepEqual(live(), [second]);
  assert.equal(exits[1].signal.aborted, false);
  assert.equal(await rpc.stopActivity(first.id), false);
  exits[1].exit.resolve({ exitCode: 1 });
  await settle();
  assert.equal(frames.at(-1).find(row => row.id === first.id).status, "aborted");
  assert.equal(frames.at(-1).find(row => row.id === second.id).status, "failed");
  assert.equal(rpc.activityDetail(second.id).exitCode, 1);
  assert.deepEqual(delivered.flatMap(message => message.details.tasks.map(task => task.taskId)), [second.id]);
  assert.doesNotMatch(JSON.stringify(frames), /private/);
});

test("a stale stop from the activity popup cannot abort a newer run", async t => {
  const inner = makeInner();
  const guard = startWrapperInRegistry(inner);
  t.after(guard.dispose);
  t.after(subscribeRunningSessions(() => {}));
  inner.startRun();
  const first = guard.wrapper.getActivity();
  inner.finishJoinedRun();
  inner.startRun();
  const second = guard.wrapper.getActivity();
  assert.notEqual(first.id, second.id);
  assert.equal(await rpc.stopActivity(first.id), false);
  assert.equal(guard.wrapper.isRunning(), true);
  inner.pendingMessageCount = 1;
  assert.equal(await rpc.stopActivity(second.id), false, "don't silently discard queued prompts");
  inner.pendingMessageCount = 0;
  assert.equal(await rpc.stopActivity(second.id), true);
  assert.equal(guard.wrapper.isRunning(), false);
});

test("a completed prompt pushes a final running frame without the session id", async () => {
  const frames = [];
  const unsubscribe = subscribeRunningSessions((ids) => frames.push([...ids]));

  const guard = startWrapperInRegistry(makeInner());
  try {
    await guard.wrapper.send({ type: "prompt", message: "hi" });
    await settle();

    const lastFrame = frames[frames.length - 1] ?? [];
    assert.deepEqual(getRunningRpcSessionIds(), [], "server still reports the finished session as running");
    assert.deepEqual(
      lastFrame,
      [],
      `last SSE frame still contains the finished session — sidebar spinner would spin forever: ${JSON.stringify(frames)}`,
    );
    // The run must have been advertised while it was active, too.
    assert.ok(frames.some((ids) => ids.includes("sid-1")), `running phase was never broadcast: ${JSON.stringify(frames)}`);
  } finally {
    unsubscribe();
    guard.dispose();
  }
});

test("a steered submission stays running until the joined run settles", async () => {
  const frames = [];
  const unsubscribe = subscribeRunningSessions((ids) => frames.push([...ids]));

  const inner = makeInner();
  const guard = startWrapperInRegistry(inner);
  try {
    inner.startRun();
    await guard.wrapper.send({ type: "prompt", message: "hi", streamingBehavior: "steer" });
    await settle();
    // Queue-time settle must NOT clear the run the message joined.
    assert.ok(getRunningRpcSessionIds().includes("sid-1"), "steered submission dropped the running id at queue time");

    inner.finishJoinedRun();
    await settle();
    assert.deepEqual(getRunningRpcSessionIds(), [], "joined run settle left the session in the running set");
    assert.deepEqual(frames[frames.length - 1], [], `no settle frame pushed: ${JSON.stringify(frames)}`);
  } finally {
    unsubscribe();
    guard.dispose();
  }
});

test("aborting a run pushes a final frame without the session id", async () => {
  const frames = [];
  const unsubscribe = subscribeRunningSessions((ids) => frames.push([...ids]));

  // A prompt whose promise never settles on its own; abort() must unblock it
  // exactly like the SDK's waitForIdle-gated abort does.
  const inner = makeInner();
  let resolvePrompt;
  inner.prompt = (_text, options) => {
    inner.startRun(options);
    return new Promise((resolve) => { resolvePrompt = resolve; });
  };
  const realAbort = inner.abort;
  inner.abort = async () => {
    await realAbort.call(inner);
    resolvePrompt?.();
  };
  const guard = startWrapperInRegistry(inner);
  try {
    await guard.wrapper.send({ type: "prompt", message: "hi" });
    assert.ok(getRunningRpcSessionIds().includes("sid-1"), "run was never advertised as running");

    await guard.wrapper.send({ type: "abort" });
    await settle();

    assert.deepEqual(getRunningRpcSessionIds(), [], "aborted session still reported as running");
    assert.deepEqual(frames[frames.length - 1], [], `no post-abort frame pushed: ${JSON.stringify(frames)}`);
  } finally {
    unsubscribe();
    guard.dispose();
  }
});
