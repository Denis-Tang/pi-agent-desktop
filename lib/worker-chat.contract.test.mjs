// The Worker is deployed separately from the desktop, so the P2 chat protocol
// exists twice: worker/chat.mjs (source of truth) and lib/worker-chat.ts. This
// test keeps them equal, and pins the one non-trivial rule: the Worker's event
// reduction must be invisible to the desktop's toClientAgentEvent().
import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";
import * as worker from "../worker/chat.mjs";

const jiti = createJiti(import.meta.url);
const desktop = { ...await jiti.import("./worker-chat.ts"), ...await jiti.import("./worker-chat-paths.ts") };
const { toClientAgentEvent } = await jiti.import("./agent-event-wire.ts");
const { MAX_ATTACHED_IMAGES, MAX_ATTACHED_IMAGE_BYTES } = await jiti.import("./image-attachments.ts");
const { isCloudWorkspaceHint } = await jiti.import("./cloud-workspace-hint.ts");

test("desktop chat constants mirror the worker", () => {
  for (const key of [
    "CHAT_PROTOCOL_VERSION", "MIN_CHAT_WORKER_VERSION", "HISTORY_MAX_BYTES", "HISTORY_TAIL_CHECK_BYTES",
    "FOLLOW_HEARTBEAT_MS", "FOLLOW_MAX_MS", "MAX_SEND_IMAGES", "MAX_SEND_IMAGE_BYTES", "MAX_SEND_IMAGES_TOTAL_BYTES",
  ]) assert.equal(desktop[key], worker[key], key);
  for (const key of ["SEND_IMAGE_TYPES", "TERMINAL_STATES", "TASK_STATES"]) {
    assert.deepEqual([...desktop[key]], [...worker[key]], key);
  }
  // A follow stream is only declared dead after missing several heartbeats.
  assert.ok(desktop.FOLLOW_IDLE_TIMEOUT_MS >= 2 * worker.FOLLOW_HEARTBEAT_MS);
});

test("cloud image limits equal the composer's attachment limits", () => {
  assert.equal(worker.MAX_SEND_IMAGES, MAX_ATTACHED_IMAGES);
  assert.equal(worker.MAX_SEND_IMAGE_BYTES, MAX_ATTACHED_IMAGE_BYTES);
  assert.ok(worker.MAX_SEND_IMAGES_TOTAL_BYTES >= worker.MAX_SEND_IMAGE_BYTES);
});

const b64 = (bytes) => Buffer.alloc(bytes, 7).toString("base64");
test("both sides accept the same image prompts", () => {
  const png = (bytes) => ({ data: b64(bytes), mimeType: "image/png" });
  const cases = [
    undefined, [], [png(10)], [png(10), { data: b64(5), mimeType: "image/webp" }],
    Array.from({ length: 10 }, () => png(1)), Array.from({ length: 11 }, () => png(1)),
    [png(worker.MAX_SEND_IMAGE_BYTES)], [png(worker.MAX_SEND_IMAGE_BYTES + 1)],
    [png(worker.MAX_SEND_IMAGE_BYTES), png(worker.MAX_SEND_IMAGE_BYTES), png(1)],
    [{ data: b64(3), mimeType: "image/svg+xml" }], [{ data: "not base64!", mimeType: "image/png" }],
    [{ data: b64(3), mimeType: "image/png", name: "x" }], [null], "images", {},
    [{ type: "image", data: b64(3), mimeType: "image/png" }], [{ type: "text", data: b64(3), mimeType: "image/png" }],
  ];
  for (const images of cases) {
    assert.equal(desktop.validSendImages(images), worker.validSendImages(images), JSON.stringify(images)?.slice(0, 80));
  }
  assert.equal(worker.validSendImages([png(worker.MAX_SEND_IMAGE_BYTES), png(worker.MAX_SEND_IMAGE_BYTES), png(1)]), false);
  // The page sends pi's ImageContent shape.
  assert.equal(worker.validSendImages([{ type: "image", data: b64(3), mimeType: "image/png" }]), true);
});

test("worker request validators", () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  assert.ok(worker.validHistoryRequest({ action: "history", id, offset: 0 }));
  assert.ok(!worker.validHistoryRequest({ action: "history", id, offset: 0, tailSha256: "a".repeat(64) }));
  assert.ok(worker.validHistoryRequest({ action: "history", id, offset: 10, tailSha256: "a".repeat(64) }));
  assert.ok(!worker.validHistoryRequest({ action: "history", id, offset: 10 }));
  assert.ok(!worker.validHistoryRequest({ action: "history", id: "x", offset: 0 }));
  assert.ok(!worker.validHistoryRequest({ action: "history", id, offset: -1 }));
  assert.ok(worker.validFollowRequest({ action: "follow", id }));
  assert.ok(worker.validFollowRequest({ action: "follow", id, runKey: id, afterSeq: 0 }));
  assert.ok(!worker.validFollowRequest({ action: "follow", id, afterSeq: 3 }));
  assert.ok(!worker.validFollowRequest({ action: "follow", id, runKey: id }));
  assert.ok(!worker.validFollowRequest({ action: "follow", id, runKey: "nope", afterSeq: 0 }));
});

test("follow frames: explicit kinds on both sides (a failed end is not a stream error)", () => {
  const runKey = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const header = { ok: true, protocol: 1, runKey, state: "running", seq: 0, bytes: 0, streaming: null };
  const cases = [
    [header, "header"],
    [{ ...header, seq: 12, bytes: 4096, streaming: { role: "assistant", content: [] } }, "header"],
    [{ ...header, protocol: 2 }, null],
    [{ ...header, runKey: "x" }, null],
    [{ ...header, state: "paused" }, null],
    [{ ...header, bytes: -1 }, null],
    [{ ok: true, protocol: 1, runKey, state: "running", lastSeq: 0, streaming: null }, null],
    [{ seq: 1, bytes: 10, event: { type: "agent_start" } }, "event"],
    [{ seq: 1, event: { type: "agent_start" } }, null],
    [{ seq: 0, bytes: 10, event: { type: "agent_start" } }, null],
    [{ seq: 2, bytes: 10, event: {} }, null],
    [{ seq: 3, bytes: 10, event: { type: "x" }, error: "boom" }, "event"],
    [{ gap: true, seq: 3, bytes: 10 }, "gap"],
    [{ gap: true, seq: 0, bytes: 10 }, null],
    [{ gap: true, seq: 3 }, null],
    [{ hb: true }, "heartbeat"],
    [{ end: true, state: "completed", bytes: 99 }, "end"],
    [{ end: true, state: "failed", bytes: 99, error: "Pi could not complete this turn." }, "end"],
    [{ end: true, state: "stopped", bytes: 0 }, "end"],
    [{ end: true, state: "failed", error: "missing bytes" }, null],
    [{ end: true, state: "running", bytes: 1 }, null],
    [{ error: "Unknown task" }, "error"],
    [{ error: "Unknown task", extra: 1 }, null],
    [[], null], ["text", null], [null, null], [{}, null],
  ];
  for (const [frame, expected] of cases) {
    const line = worker.encodeFrame(frame);
    assert.ok(line.endsWith("\n") && !line.slice(0, -1).includes("\n"));
    assert.equal(worker.followFrameKind(frame), expected, `worker ${JSON.stringify(frame)}`);
    assert.equal(desktop.parseFollowLine(line.trimEnd())?.kind ?? null, expected, `desktop ${JSON.stringify(frame)}`);
  }
  const failed = desktop.parseFollowLine(JSON.stringify({ end: true, state: "failed", bytes: 5, error: "x" }));
  assert.deepEqual(failed, { kind: "end", state: "failed", bytes: 5, error: "x" });
  assert.equal(desktop.parseFollowLine("{not json"), null);
});

test("worker session ids are never UUIDs and parse without I/O", () => {
  const serverId = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";
  const taskId = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const id = desktop.workerSessionId({ serverId, taskId });
  assert.equal(id, `worker.${serverId}.${taskId}`);
  assert.deepEqual(desktop.parseWorkerSessionId(id), { serverId, taskId });
  for (const bad of [taskId, `worker.${serverId}`, `worker.${serverId}.${taskId}.x`, `Worker.${serverId}.${taskId}`,
    `worker.${serverId.toUpperCase()}.${taskId}`, `worker.${serverId}/${taskId}`, "", null, 7]) {
    assert.equal(desktop.parseWorkerSessionId(bad), undefined, String(bad));
  }
  assert.throws(() => desktop.workerSessionId({ serverId: "x", taskId }));
});

test("history headers", () => {
  assert.deepEqual(desktop.parseHistoryHeader({ ok: true, size: 10, offset: 0, length: 10 }), { ok: true, size: 10, offset: 0, length: 10 });
  assert.deepEqual(desktop.parseHistoryHeader({ ok: true, reset: true, size: 4 }), { ok: true, reset: true, size: 4 });
  assert.equal(desktop.parseHistoryHeader({ ok: true, size: 10, offset: 5, length: 10 }), null);
  assert.equal(desktop.parseHistoryHeader({ ok: true, size: 1e9, offset: 0, length: desktop.HISTORY_MAX_BYTES + 1 }), null);
  assert.deepEqual(desktop.parseHistoryHeader({ error: "Unknown task" }), { error: "Unknown task" });
});

// ------------------------------------------------------------ event reduction

const assistantPartial = {
  role: "assistant",
  content: [
    { type: "thinking", thinking: "plan", thinkingSignature: "sig-1" },
    { type: "text", text: "Hel", textSignature: "sig-2" },
    { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" }, thoughtSignature: "sig-3" },
  ],
  api: "openai-responses", provider: "openai", model: "gpt", usage: {}, stopReason: "stop", timestamp: 1,
};
const toolResult = {
  role: "toolResult", toolCallId: "call_1", toolName: "bash", isError: false, timestamp: 2,
  content: [{ type: "text", text: "a\nb" }, { type: "image", data: b64(30), mimeType: "image/png" }],
  details: { truncation: { truncated: false }, fullOutputPath: "/tmp/x", huge: "x".repeat(1000) },
};
const events = [
  { type: "agent_start" },
  { type: "turn_start" },
  { type: "turn_end", message: assistantPartial, toolResults: [toolResult] },
  { type: "entry_appended", entry: { type: "custom", data: "x".repeat(100) } },
  { type: "message_start", message: { role: "system", content: "prompt", sections: {} } },
  { type: "message_end", message: { role: "system", content: "prompt", sections: {} } },
  { type: "message_start", message: { role: "user", content: [{ type: "text", text: "hi" }, { type: "image", data: b64(30), mimeType: "image/png" }] } },
  { type: "message_end", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
  { type: "message_start", message: assistantPartial },
  { type: "message_update", message: assistantPartial, assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "l", partial: assistantPartial } },
  { type: "message_update", message: assistantPartial, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "p", partial: assistantPartial } },
  { type: "message_update", message: assistantPartial, assistantMessageEvent: { type: "toolcall_start", contentIndex: 2, partial: assistantPartial } },
  { type: "message_update", message: assistantPartial, assistantMessageEvent: { type: "toolcall_delta", contentIndex: 2, delta: "{\"c", partial: assistantPartial } },
  { type: "message_update", message: assistantPartial, assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "?", partial: assistantPartial } },
  { type: "message_update", message: assistantPartial, assistantMessageEvent: { type: "toolcall_end", contentIndex: 2, toolCall: assistantPartial.content[2], partial: assistantPartial } },
  { type: "message_update", message: assistantPartial, assistantMessageEvent: { type: "done", reason: "stop", message: assistantPartial } },
  { type: "message_update", message: assistantPartial, assistantMessageEvent: "broken" },
  { type: "message_end", message: assistantPartial },
  { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "ls" } },
  { type: "tool_execution_update", toolCallId: "call_1", toolName: "bash", args: { command: "ls" }, partialResult: { content: [{ type: "text", text: "a" }], details: { huge: "x".repeat(500) } } },
  { type: "tool_execution_update", toolCallId: "cm", toolName: "codemode", args: {}, partialResult: { content: [], details: { calls: Array.from({ length: 250 }, (_, i) => ({ i })) } } },
  { type: "tool_execution_start", toolCallId: "call_1/1", toolName: "read", args: { path: "a" }, parentToolCallId: "call_1" },
  { type: "tool_execution_update", toolCallId: "call_1/1", toolName: "read", args: {}, partialResult: {}, parentToolCallId: "call_1" },
  { type: "tool_execution_end", toolCallId: "call_1/1", toolName: "read", result: { content: [] }, isError: false, parentToolCallId: "call_1" },
  { type: "tool_execution_end", toolCallId: "call_1", toolName: "bash", result: { content: [{ type: "text", text: "x".repeat(2000) }] }, isError: true },
  { type: "message_start", message: toolResult },
  { type: "message_end", message: toolResult },
  { type: "compaction_start", reason: "threshold" },
  { type: "compaction_end", reason: "threshold", result: { summary: "s" }, aborted: false, willRetry: false },
  { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: "e" },
  { type: "agent_end", messages: [assistantPartial, toolResult] },
  { type: "agent_settled" },
];

test("the worker's event reduction is invisible to toClientAgentEvent", () => {
  for (const event of events) {
    const label = `${event.type}/${event.assistantMessageEvent?.type ?? event.message?.role ?? ""}`;
    const slim = worker.slimEvent(event);
    const direct = toClientAgentEvent(event);
    assert.equal(slim === null, direct === null, `null parity ${label}`);
    if (slim) {
      assert.deepEqual(toClientAgentEvent(slim), direct, label);
      // The stored form must never carry `partial` (it makes the log quadratic).
      assert.ok(!JSON.stringify(slim).includes("\"partial\""), `partial leaked ${label}`);
      assert.equal(worker.isDroppableWireEvent(slim), direct ? worker.isDroppableWireEvent(direct) : false, `droppable ${label}`);
    }
  }
});

test("versions compare numerically on both sides", () => {
  const pairs = [["0.3.0", "0.2.0"], ["0.10.0", "0.9.9"], ["1.0", "1.0.0"], ["0.2.0", "0.3.0"], ["x", "0"]];
  for (const [a, b] of pairs) assert.equal(Math.sign(desktop.compareVersions(a, b)), Math.sign(worker.compareVersions(a, b)), `${a} vs ${b}`);
  assert.ok(worker.compareVersions("0.3.0", worker.MIN_CHAT_WORKER_VERSION) >= 0);
});

test("worker project cwd: accepted repos, presentation hint, never a Debian task hint", () => {
  const serverId = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";
  for (const repo of ["Denis-Tang/pi-agent-desktop", "a/b", "octo-cat/hello.world", "x/_y"]) {
    const cwd = desktop.workerProjectCwd(serverId, repo);
    assert.ok(desktop.isWorkerProjectCwdHint(cwd), cwd);
    assert.ok(!isCloudWorkspaceHint(cwd), cwd);
  }
  for (const repo of ["-a/b", "a-/b", "a/..", "a/.", "a/b.git", "a/b/c", "a", `${"a".repeat(40)}/b`, "a b/c"]) {
    assert.throws(() => desktop.workerProjectCwd(serverId, repo), /Invalid worker project/, repo);
  }
  assert.throws(() => desktop.workerProjectCwd("not-a-uuid", "a/b"));
  assert.ok(!desktop.isWorkerProjectCwdHint("D:/code/pi-agent-desktop"));
});
