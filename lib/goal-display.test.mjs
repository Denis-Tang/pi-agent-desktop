import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const {
  CANCEL_GOAL_TOOL_NAME,
  COMPLETE_GOAL_TOOL_NAME,
  normalizeActiveGoal,
  parseGoalReminderMessage,
  parseGoalStatusMessage,
  parseGoalToolCall,
  parseGoalWidgetLines,
} = await jiti.import("./goal-display.ts");
const {
  buildGoalAuditReminder,
  formatGoalStatusMessage,
  formatGoalWidgetLines,
} = await jiti.import("./goal-extension.ts");

test("normalizeActiveGoal validates active goal snapshots and ignores terminal/malformed records", () => {
  const active = normalizeActiveGoal({
    id: "g1",
    objective: "Ship native goal UI",
    status: "active",
    startedAt: 10_000,
    continuations: 2,
    waitingForHelpers: true,
  });
  assert.deepEqual(active, {
    id: "g1",
    objective: "Ship native goal UI",
    status: "active",
    startedAt: 10_000,
    continuations: 2,
    waitingForHelpers: true,
  });

  assert.equal(normalizeActiveGoal({ id: "g2", objective: "Done", status: "completed", startedAt: 1, continuations: 0 }), null);
  assert.equal(normalizeActiveGoal({ id: "", objective: "Bad", status: "active", startedAt: 1 }), null);
  assert.equal(normalizeActiveGoal(null), null);
});

test("parseGoalWidgetLines parses built-in goal widget lines strictly and rejects unrelated widgets", () => {
  const lines = formatGoalWidgetLines(
    {
      id: "g1",
      objective: "Refactor goal views and verify tests",
      status: "active",
      startedAt: 10_000,
      continuations: 3,
    },
    135_000,
    { waitingForHelpers: true },
  );
  assert.deepEqual(parseGoalWidgetLines(lines), {
    objective: "Refactor goal views and verify tests",
    elapsedText: "2m 5s",
    continuations: 3,
    waitingForHelpers: true,
  });

  // Unrelated third-party widget using the same key must not be hijacked.
  assert.equal(parseGoalWidgetLines(["Custom third-party header", "Status ok"]), null);
  assert.equal(parseGoalWidgetLines(["Active Goal · 5s", "Missing cancel hint"]), null);
});

test("parseGoalStatusMessage supports both structured details and legacy markdown-only messages", () => {
  const active = {
    id: "g2",
    objective: "Implement native Goal UI",
    status: "active",
    startedAt: 10_000,
    continuations: 1,
  };
  const completed = {
    id: "g1",
    objective: "Audit theme tokens",
    status: "completed",
    startedAt: 1_000,
    completedAt: 9_000,
    continuations: 0,
    summary: "All tokens verified",
  };
  const cancelled = {
    id: "g0",
    objective: "Old draft",
    status: "cancelled",
    startedAt: 500,
    cancelledAt: 2_500,
    continuations: 0,
    cancelReason: "Replaced by a new /goal.",
  };

  const structured = parseGoalStatusMessage({
    content: formatGoalStatusMessage({ active, history: [cancelled, completed, active] }, 70_000),
    details: { active, history: [cancelled, completed, active], timestamp: 70_000 },
    timestamp: 70_000,
  });
  assert.equal(structured?.active?.objective, "Implement native Goal UI");
  assert.equal(structured?.active?.elapsedMs, 60_000);
  assert.equal(structured?.active?.continuations, 1);
  assert.equal(structured?.history.length, 2);
  assert.equal(structured?.history[0].status, "completed");
  assert.equal(structured?.history[0].durationMs, 8_000);
  assert.equal(structured?.history[0].detail, "All tokens verified");
  assert.equal(structured?.history[1].status, "cancelled");

  // Legacy v1.1.5 markdown without details.
  const legacy = parseGoalStatusMessage({
    content: formatGoalStatusMessage({ active, history: [completed, active] }, 70_000),
    timestamp: 70_000,
  });
  assert.equal(legacy?.active?.objective, "Implement native Goal UI");
  assert.equal(legacy?.active?.elapsedText, "1m 0s");
  assert.equal(legacy?.active?.continuations, 1);
  assert.equal(legacy?.history.length, 1);
  assert.equal(legacy?.history[0].objective, "Audit theme tokens");
  assert.equal(legacy?.history[0].detail, "All tokens verified");
  assert.equal(legacy?.history[0].durationText, "8s");

  // Idle legacy message.
  const idle = parseGoalStatusMessage({
    content: formatGoalStatusMessage({ active: null, history: [] }, 70_000),
  });
  assert.equal(idle?.active, null);
  assert.deepEqual(idle?.history, []);
});

test("parseGoalReminderMessage handles structured details and legacy stop-hook text without raw bracket header", () => {
  const goal = {
    id: "g1",
    objective: "Verify build and screenshots",
    status: "active",
    startedAt: 10_000,
    continuations: 2,
  };
  const content = buildGoalAuditReminder(goal, 95_000);

  const structured = parseGoalReminderMessage({
    content,
    details: { goalId: "g1", continuation: 2, elapsedMs: 85_000, objective: goal.objective },
  });
  assert.equal(structured.continuation, 2);
  assert.equal(structured.elapsedText, "1m 25s");
  assert.equal(structured.objective, "Verify build and screenshots");
  assert.doesNotMatch(structured.bodyText, /\[Goal Mode Stop Hook/);
  assert.doesNotMatch(structured.bodyText, /Original goal request:/);
  assert.match(structured.bodyText, /Before finishing, audit your work thoroughly/);

  // Legacy reminder without elapsedMs/objective in details.
  const legacy = parseGoalReminderMessage({
    content,
    details: { goalId: "g1", continuation: 2 },
  });
  assert.equal(legacy.continuation, 2);
  assert.equal(legacy.elapsedText, "1m 25s");
  assert.equal(legacy.objective, "Verify build and screenshots");
});

test("parseGoalToolCall extracts structured completion, cancellation, and error states without leaking model instructions", () => {
  const completed = parseGoalToolCall({
    toolName: COMPLETE_GOAL_TOOL_NAME,
    input: {
      summary: "Redesign finished",
      evidence: ["npm test passed", "e2e/goal-ui.mjs passed"],
    },
    result: {
      content: [{ type: "text", text: "Goal marked complete (1m 5s, 2 evidence items). Present your final verified summary to the user." }],
      details: {
        id: "g1",
        objective: "Improve goal UI",
        status: "completed",
        startedAt: 10_000,
        completedAt: 75_000,
        continuations: 1,
        summary: "Redesign finished",
        evidence: ["npm test passed", "e2e/goal-ui.mjs passed"],
      },
      isError: false,
    },
  });
  assert.equal(completed?.status, "completed");
  assert.equal(completed?.durationMs, 65_000);
  assert.equal(completed?.summary, "Redesign finished");
  assert.deepEqual(completed?.evidence, ["npm test passed", "e2e/goal-ui.mjs passed"]);
  assert.equal(completed?.errorText, undefined);

  const staleError = parseGoalToolCall({
    toolName: COMPLETE_GOAL_TOOL_NAME,
    input: { summary: "Old", evidence: ["a"] },
    result: {
      content: [{ type: "text", text: "The active goal changed during this request. No goal was modified; use the current objective." }],
      details: { status: "stale_goal" },
      isError: true,
    },
  });
  assert.equal(staleError?.status, "error");
  assert.match(staleError?.errorText ?? "", /active goal changed/);

  const cancelled = parseGoalToolCall({
    toolName: CANCEL_GOAL_TOOL_NAME,
    input: { reason: "User asked to stop" },
    result: {
      content: [{ type: "text", text: "Goal cancelled (User asked to stop). You may now conclude your turn normally." }],
      details: {
        id: "g2",
        objective: "Cancelled work",
        status: "cancelled",
        startedAt: 20_000,
        cancelledAt: 32_000,
        continuations: 0,
        cancelReason: "User asked to stop",
      },
      isError: false,
    },
  });
  assert.equal(cancelled?.status, "cancelled");
  assert.equal(cancelled?.reason, "User asked to stop");
  assert.equal(cancelled?.durationMs, 12_000);
  assert.equal(cancelled?.errorText, undefined);
});
