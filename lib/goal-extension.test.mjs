import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const {
  CANCEL_GOAL_TOOL_NAME,
  COMPLETE_GOAL_TOOL_NAME,
  GOAL_ENTRY_TYPE,
  GOAL_EXTENSION_PATH,
  buildGoalAuditReminder,
  buildGoalPromptSection,
  formatGoalElapsed,
  formatGoalStatusMessage,
  formatGoalWidgetLines,
  preferUserGoalExtension,
  reconstructGoalState,
} = await jiti.import("./goal-extension.ts");

function customEntry(data, customType = GOAL_ENTRY_TYPE) {
  return { type: "custom", id: "e1", parentId: null, timestamp: "2026-12-26T00:00:00Z", customType, data };
}

test("reconstructGoalState tracks active goal, updates, replacements, and ignores malformed entries", () => {
  const entries = [
    customEntry({ id: "bad-missing-objective", status: "active", startedAt: 1000 }),
    customEntry({ id: "g1", objective: "First goal", status: "active", startedAt: 1000, continuations: 0 }),
    customEntry({ id: "g1", objective: "First goal", status: "active", startedAt: 1000, continuations: 2 }),
    customEntry({
      id: "g1",
      objective: "First goal",
      status: "completed",
      startedAt: 1000,
      completedAt: 5000,
      continuations: 2,
      summary: "All tests pass",
      evidence: ["npm test passed"],
    }),
    customEntry({ id: "g2", objective: "Second goal", status: "active", startedAt: 6000, continuations: 1 }),
  ];

  const state = reconstructGoalState(entries);
  assert.equal(state.active?.id, "g2");
  assert.equal(state.active?.continuations, 1);
  assert.equal(state.history.length, 2);
  assert.equal(state.history[0].status, "completed");
  assert.deepEqual(state.history[0].evidence, ["npm test passed"]);
  assert.equal(state.history[1].status, "active");

  const afterCancel = reconstructGoalState([
    ...entries,
    customEntry({
      id: "g2",
      objective: "Second goal",
      status: "cancelled",
      startedAt: 6000,
      cancelledAt: 9000,
      continuations: 1,
      cancelReason: "User cancelled",
    }),
  ]);
  assert.equal(afterCancel.active, null);
  assert.equal(afterCancel.history.length, 2);
  assert.equal(afterCancel.history[1].status, "cancelled");
});

test("format helpers render elapsed durations, widgets, prompt sections, reminders, and status summaries", () => {
  assert.equal(formatGoalElapsed(0), "0s");
  assert.equal(formatGoalElapsed(45_000), "45s");
  assert.equal(formatGoalElapsed(125_000), "2m 5s");
  assert.equal(formatGoalElapsed(3_720_000), "1h 2m");

  const goal = {
    id: "g1",
    objective: "Migrate auth package to OAuth2 and ensure all unit tests pass",
    status: "active",
    startedAt: 10_000,
    continuations: 2,
  };
  const widget = formatGoalWidgetLines(goal, 75_000, { waitingForHelpers: true });
  assert.equal(widget.length, 2);
  assert.match(widget[0], /Active Goal · 1m 5s · continuation #2 · waiting for helpers/);
  assert.match(widget[1], /Migrate auth package/);

  const section = buildGoalPromptSection(goal, 75_000);
  assert.match(section, /Goal Mode/);
  assert.match(section, new RegExp(COMPLETE_GOAL_TOOL_NAME));
  assert.match(section, new RegExp(CANCEL_GOAL_TOOL_NAME));
  assert.match(section, /Migrate auth package/);

  const reminder = buildGoalAuditReminder(goal, 75_000);
  assert.match(reminder, /continuation #2/);
  assert.match(reminder, /elapsed 1m 5s/);
  assert.match(reminder, /Migrate auth package/);
  assert.match(reminder, /checklist/);

  const statusText = formatGoalStatusMessage({
    active: goal,
    history: [
      {
        id: "g0",
        objective: "Old task",
        status: "completed",
        startedAt: 1000,
        completedAt: 4000,
        continuations: 0,
        summary: "Done",
      },
      goal,
    ],
  }, 75_000);
  assert.match(statusText, /\*\*Active Goal\*\*/);
  assert.match(statusText, /\[Completed · 3s\] Old task — Done/);
});

test("preferUserGoalExtension steps aside when a user extension registers /goal or goal tools", () => {
  const host = {
    path: GOAL_EXTENSION_PATH,
    commands: new Map([["goal", {}], ["goal-cancel", {}]]),
    tools: new Map([[COMPLETE_GOAL_TOOL_NAME, {}], [CANCEL_GOAL_TOOL_NAME, {}]]),
  };
  const unrelated = {
    path: "/ext/other.ts",
    commands: new Map([["other", {}]]),
    tools: new Map([["other_tool", {}]]),
  };
  const baseNoConflict = { extensions: [unrelated, host], errors: [] };
  assert.equal(preferUserGoalExtension(baseNoConflict), baseNoConflict);

  const userGoal = {
    path: "/ext/pi-goal-x/index.ts",
    commands: new Map([["goal", {}]]),
    tools: new Map(),
  };
  const resolved = preferUserGoalExtension({
    extensions: [userGoal, host],
    errors: [
      { path: GOAL_EXTENSION_PATH, error: 'Command "/goal" conflicts with /ext/pi-goal-x/index.ts' },
      { path: "/ext/pi-goal-x/index.ts", error: "unrelated warning" },
    ],
  });
  assert.deepEqual(resolved.extensions.map((ext) => ext.path), ["/ext/pi-goal-x/index.ts"]);
  assert.deepEqual(resolved.errors, [{ path: "/ext/pi-goal-x/index.ts", error: "unrelated warning" }]);
});

test("rpc-manager wires createGoalExtension and preferUserGoalExtension on normal sessions", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  assert.match(source, /import \{ createGoalExtension, preferUserGoalExtension \} from "\.\/goal-extension"/);
  assert.match(source, /createGoalExtension\(\{/);
  assert.match(source, /preferUserGoalExtension\(/);
});
