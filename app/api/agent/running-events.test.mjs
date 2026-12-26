import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { subscribeAppEvents } from "../../../lib/app-event-stream.ts";

const routeSource = readFileSync(new URL("./running/events/route.ts", import.meta.url), "utf8");
const rpcManagerSource = readFileSync(new URL("../../../lib/rpc-manager.ts", import.meta.url), "utf8");

test("running SSE frames carry the session-list version and the session UI state revision for cross-window refresh", () => {
  assert.match(routeSource, /import \{ getSessionListVersion \} from "@\/lib\/session-reader"/);
  const frame = routeSource.slice(routeSource.indexOf("const frame = (ids: string[]) => ({"));
  const body = frame.slice(0, frame.indexOf("});"));
  assert.match(body, /type: "running"/);
  assert.match(body, /sessionListVersion: getSessionListVersion\(\)/);
  // Pins and archive changed in another window (#272).
  assert.match(body, /sessionUiStateRevision: getSessionUiStateRevision\(\)/);
  // The initial snapshot and every subscriber frame go through it.
  assert.match(routeSource, /subscribeRunningSessions\(\(ids\) => \{\s*encode\(frame\(ids\)\);/);
  assert.match(routeSource, /encode\(frame\(getRunningRpcSessionIds\(\)\)\);/);
  assert.doesNotMatch(routeSource, /encode\(\{ type: "running"/);
});

test("running-state broadcasts fire on both agent_start and agent_end", () => {
  const start = rpcManagerSource.indexOf('if (event.type === "agent_start")');
  const end = rpcManagerSource.indexOf('if (event.type === "agent_end")');
  assert.ok(start !== -1 && end !== -1);
  const startBlock = rpcManagerSource.slice(start, end);
  assert.match(startBlock, /notifyRunningChange\(\)/);
  assert.match(rpcManagerSource.slice(end, end + 400), /notifyRunningChange\(\)/);
});

test("session_info_changed invalidates the list cache and broadcasts a version frame", () => {
  const idx = rpcManagerSource.indexOf('if (event.type === "session_info_changed")');
  assert.ok(idx !== -1);
  const block = rpcManagerSource.slice(idx, idx + 400);
  assert.match(block, /invalidateSessionListCache\(\)/);
  assert.match(block, /notifyRunningChange\(\)/);
});

test("live shell counts reach both snapshots and the shared app stream without exposing commands", { timeout: 15_000 }, async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-web-background-events-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const cleanup = [];
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(agentDir, { recursive: true, force: true });
  });
  const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
  const { GET: openRunningEvents } = await jiti.import("./running/events/route.ts");
  const { GET: getRunning } = await jiti.import("./running/route.ts");
  const { GET: getSessions } = await jiti.import("../sessions/route.ts");
  const { SessionToolWaits } = await jiti.import("../../../lib/session-tool-waits.ts");
  const { notifyRunningChange } = await jiti.import("../../../lib/rpc-manager.ts");
  const waits = new SessionToolWaits(notifyRunningChange);
  const previousSessions = globalThis.__piSessions;
  const sessionId = "active-session";
  globalThis.__piSessions = new Map([[sessionId, {
    sessionId,
    isRunning: () => true,
    isAwaitingInput: () => false,
    hasSuppressedCompletionNotifications: () => false,
    get hasShellWork() { return waits.active; },
    get backgroundShellTasks() { return waits.shell.backgroundTasks; },
  }]]);
  cleanup.push(() => { waits.cancel(); globalThis.__piSessions = previousSessions; });

  const connections = [];
  class TestEventSource {
    constructor(url) {
      assert.equal(url, "/api/agent/running/events");
      connections.push(this);
      this.response = openRunningEvents(new Request(`http://localhost${url}`));
    }
    close() {}
  }
  const globals = { EventSource: globalThis.EventSource, document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { EventSource: TestEventSource, document: new EventTarget(), window: new EventTarget() });
  cleanup.push(() => Object.assign(globalThis, globals));
  const frames = [];
  cleanup.push(subscribeAppEvents({ onFrame: frame => { if (frame.type === "running") frames.push(frame); } }));
  const [connection] = connections;
  const { body } = await connection.response;
  const reader = body.getReader();
  cleanup.push(() => reader.cancel());
  const decoder = new TextDecoder();
  const next = async () => {
    const { value } = await reader.read();
    const data = decoder.decode(value).trim().slice("data: ".length);
    connection.onmessage({ data });
    return JSON.parse(data);
  };
  const initial = await next();
  assert.deepEqual(initial.backgroundTasks, {});
  assert.equal((await next()).type, "scheduler_owner");

  const bashJob = Promise.withResolvers();
  const psJob = Promise.withResolvers();
  cleanup.push(() => { bashJob.resolve({ exitCode: 0 }); psJob.resolve({ exitCode: 0 }); });
  const bash = waits.shell.wrap("bash", { exec: () => bashJob.promise });
  const ps = waits.shell.wrap("powershell", { exec: () => psJob.promise });
  const startedAt = Date.now();
  const first = assert.rejects(bash.exec("test-private-command", ".", { onData() {} }), /still running/);
  assert.deepEqual((await (await getRunning()).json()).backgroundTasks, {}, "no foreground shell count");
  waits.setSteering(true);
  await first;
  await next();
  await assert.rejects(ps.exec("another-private-command", ".", { onData() {} }), /still running/);
  const both = (await next()).backgroundTasks;
  assert.deepEqual(both[sessionId].map(({ kind, label }) => [kind, label]), [["shell", "Bash"], ["shell", "PowerShell"]]);
  assert.ok(both[sessionId].every(task => Number.isInteger(task.startedAt) && task.startedAt >= startedAt && task.startedAt <= Date.now()));
  assert.ok(both[sessionId].every(task => Object.keys(task).length === 3));
  const late = [];
  cleanup.push(subscribeAppEvents({ onFrame: frame => { if (frame.type === "running") late.push(frame); } }));
  assert.equal(connections.length, 1);
  assert.deepEqual(late.at(-1).backgroundTasks, both);
  assert.deepEqual((await (await getRunning()).json()).backgroundTasks, both);
  const sessions = await getSessions(new Request("http://localhost/api/sessions?summary=1"));
  assert.equal(sessions.status, 200);
  assert.deepEqual((await sessions.json()).backgroundTasks, both);

  bashJob.resolve({ exitCode: 0 });
  assert.deepEqual((await next()).backgroundTasks, { [sessionId]: [both[sessionId][1]] });
  psJob.resolve({ exitCode: 0 });
  assert.deepEqual((await next()).backgroundTasks, {});
  assert.deepEqual(frames.map(frame => frame.backgroundTasks[sessionId]?.length ?? 0), [0, 1, 2, 1, 0]);
  assert.ok(frames.every(frame =>
    frame.runningSessionIds[0] === sessionId && frame.sessionListVersion === initial.sessionListVersion));
  assert.deepEqual(frames.at(-1).subagentsActiveSessionIds, [sessionId], "pending reports only affect the legacy completion gate");

  waits.cancel();
  const cleared = await next();
  assert.deepEqual(cleared.backgroundTasks, {});
  assert.deepEqual(cleared.subagentsActiveSessionIds, [], "clearing pending reports broadcasts the subagentsActive transition");
});

test("isRunning consults the SDK's isIdle so retry backoff is not mistaken for idle", () => {
  const idx = rpcManagerSource.indexOf("isRunning(): boolean");
  const block = rpcManagerSource.slice(idx, rpcManagerSource.indexOf("evictIfDiskAhead"));
  assert.match(block, /this\.inner\.isIdle/);
  assert.match(block, /sdkIdle === false/);
});

test("idle-timer resets cover retry backoff events", () => {
  const set = rpcManagerSource.slice(
    rpcManagerSource.indexOf("const IDLE_RESET_EVENT_TYPES"),
    rpcManagerSource.indexOf("]);", rpcManagerSource.indexOf("const IDLE_RESET_EVENT_TYPES")),
  );
  for (const type of ["auto_retry_start", "summarization_retry_scheduled", "summarization_retry_attempt_start"]) {
    assert.match(set, new RegExp(`"${type}"`));
  }
  assert.doesNotMatch(set, /"auto_compaction_end"/);
});
