import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { ActiveGoalBar } = await jiti.import("./ActiveGoalBar.tsx");
const { GoalReminderMessageView, GoalStatusMessageView } = await jiti.import("./GoalMessageView.tsx");
const { MessageView } = await jiti.import("./MessageView.tsx");
const {
  CANCEL_GOAL_TOOL_NAME,
  COMPLETE_GOAL_TOOL_NAME,
  GOAL_REMINDER_MESSAGE_TYPE,
  GOAL_STATUS_MESSAGE_TYPE,
  parseGoalReminderMessage,
  parseGoalStatusMessage,
} = await jiti.import("@/lib/goal-display.ts");
const { buildGoalAuditReminder, formatGoalStatusMessage } = await jiti.import("@/lib/goal-extension.ts");

function render(element) {
  return renderToStaticMarkup(React.createElement(I18nProvider, null, element));
}

test("ActiveGoalBar renders compact native goal banner with live elapsed time and cancel button", () => {
  const html = render(
    React.createElement(ActiveGoalBar, {
      goal: {
        id: "g1",
        objective: "Polish goal UI components and verify light/dark layout",
        startedAt: 10_000,
        continuations: 2,
        waitingForHelpers: true,
      },
      running: true,
      nowMs: 85_000,
      onCancel: () => {},
    }),
  );

  assert.match(html, /goal-active-bar is-running/);
  assert.match(html, /Polish goal UI components and verify light\/dark layout/);
  assert.match(html, /1m 15s/);
  assert.match(html, /Pass 2/);
  assert.match(html, /Waiting/);
  assert.match(html, /Cancel/);
  assert.doesNotMatch(html, /pi-goal/);
  assert.doesNotMatch(html, /\/goal-cancel to stop/);
});

test("MessageView routes pi-web:goal-status to GoalStatusMessageView instead of raw CustomMessageView", () => {
  const active = {
    id: "g2",
    objective: "Ship goal UI polish",
    status: "active",
    startedAt: 10_000,
    continuations: 1,
  };
  const past = {
    id: "g1",
    objective: "Audit old widget",
    status: "completed",
    startedAt: 1_000,
    completedAt: 5_000,
    continuations: 0,
    summary: "Replaced TUI dump",
  };
  const html = render(
    React.createElement(MessageView, {
      message: {
        role: "custom",
        customType: GOAL_STATUS_MESSAGE_TYPE,
        content: formatGoalStatusMessage({ active, history: [past, active] }, 40_000),
        display: true,
        details: { active, history: [past, active], timestamp: 40_000 },
        timestamp: 40_000,
      },
    }),
  );

  assert.match(html, /goal-status-card/);
  assert.match(html, /Ship goal UI polish/);
  assert.match(html, /Audit old widget/);
  assert.match(html, /Replaced TUI dump/);
  assert.match(html, /30s/);
  assert.doesNotMatch(html, /Pi Web:Goal Status/);
  assert.doesNotMatch(html, /pi-web:goal-status/);

  // Direct legacy render also works without details.
  const legacyData = parseGoalStatusMessage({
    content: formatGoalStatusMessage({ active: null, history: [] }, 40_000),
  });
  assert.ok(legacyData);
  const idleHtml = render(React.createElement(GoalStatusMessageView, { data: legacyData }));
  assert.match(idleHtml, /No active goal on this branch/);
  assert.match(idleHtml, /\/goal &lt;objective&gt;/);
});

test("MessageView routes pi-web:goal-reminder to a collapsed GoalReminderMessageView without raw debug chrome", () => {
  const goal = {
    id: "g1",
    objective: "Verify all tests pass",
    status: "active",
    startedAt: 10_000,
    continuations: 1,
  };
  const content = buildGoalAuditReminder(goal, 34_000);
  const html = render(
    React.createElement(MessageView, {
      message: {
        role: "custom",
        customType: GOAL_REMINDER_MESSAGE_TYPE,
        content,
        display: false,
        details: { goalId: "g1", continuation: 1, elapsedMs: 24_000, objective: goal.objective },
        timestamp: 34_000,
      },
    }),
  );

  assert.match(html, /goal-reminder-card/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /Goal check · Pass 1/);
  assert.match(html, /24s/);
  assert.doesNotMatch(html, /Pi Web:Goal Reminder/);
  assert.doesNotMatch(html, /Hidden extension message/);
  assert.doesNotMatch(html, /Goal Mode Stop Hook/);
  assert.doesNotMatch(html, /Before finishing, audit your work/);

  const parsed = parseGoalReminderMessage({ content, details: { goalId: "g1", continuation: 1 } });
  const directHtml = render(React.createElement(GoalReminderMessageView, { data: parsed }));
  assert.match(directHtml, /Verify all tests pass/);
});

test("MessageView renders complete_goal and cancel_goal as native GoalToolView cards without raw JSON or model prompt text", () => {
  const completeCallId = "call-complete-1";
  const cancelCallId = "call-cancel-1";
  const toolResults = new Map([
    [
      completeCallId,
      {
        role: "toolResult",
        toolCallId: completeCallId,
        toolName: COMPLETE_GOAL_TOOL_NAME,
        content: [{ type: "text", text: "Goal marked complete (1m 5s, 2 evidence items). Present your final verified summary to the user." }],
        details: {
          id: "g1",
          objective: "Polish goal UI",
          status: "completed",
          startedAt: 10_000,
          completedAt: 75_000,
          continuations: 1,
          summary: "Implemented native goal cards and bar",
          evidence: ["npm test passed", "e2e/goal-ui.mjs passed"],
        },
        isError: false,
        timestamp: 75_000,
      },
    ],
    [
      cancelCallId,
      {
        role: "toolResult",
        toolCallId: cancelCallId,
        toolName: CANCEL_GOAL_TOOL_NAME,
        content: [{ type: "text", text: "Goal cancelled (User requested stop). You may now conclude your turn normally." }],
        details: {
          id: "g2",
          objective: "Old task",
          status: "cancelled",
          startedAt: 10_000,
          cancelledAt: 22_000,
          continuations: 0,
          cancelReason: "User requested stop",
        },
        isError: false,
        timestamp: 22_000,
      },
    ],
  ]);

  const html = render(
    React.createElement(MessageView, {
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            toolCallId: completeCallId,
            toolName: COMPLETE_GOAL_TOOL_NAME,
            input: {
              summary: "Implemented native goal cards and bar",
              evidence: ["npm test passed", "e2e/goal-ui.mjs passed"],
            },
          },
          {
            type: "toolCall",
            toolCallId: cancelCallId,
            toolName: CANCEL_GOAL_TOOL_NAME,
            input: { reason: "User requested stop" },
          },
        ],
        timestamp: 75_000,
      },
      toolResults,
    }),
  );

  assert.match(html, /goal-tool-card is-completed/);
  assert.match(html, /Goal completed/);
  assert.match(html, /Implemented native goal cards and bar/);
  assert.match(html, /2 checks/);
  assert.match(html, /1m 5s/);
  assert.match(html, /goal-tool-card is-cancelled/);
  assert.match(html, /Goal cancelled/);
  assert.match(html, /User requested stop/);
  assert.match(html, /12s/);
  assert.doesNotMatch(html, /complete_goal/);
  assert.doesNotMatch(html, /cancel_goal/);
  assert.doesNotMatch(html, /Present your final verified summary/);
  assert.doesNotMatch(html, /conclude your turn normally/);
});

test("MessageView renders rejected complete_goal as error without misleading completed title or evidence pill", () => {
  const callId = "call-complete-stale";
  const html = render(
    React.createElement(MessageView, {
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            toolCallId: callId,
            toolName: COMPLETE_GOAL_TOOL_NAME,
            input: { summary: "Old work", evidence: ["check 1"] },
          },
        ],
        timestamp: 80_000,
      },
      toolResults: new Map([
        [
          callId,
          {
            role: "toolResult",
            toolCallId: callId,
            toolName: COMPLETE_GOAL_TOOL_NAME,
            content: [{ type: "text", text: "The active goal changed during this request." }],
            details: { status: "stale_goal" },
            isError: true,
            timestamp: 80_000,
          },
        ],
      ]),
    }),
  );

  assert.match(html, /goal-tool-card is-error/);
  assert.match(html, /Goal not completed/);
  assert.match(html, /rejected/);
  assert.doesNotMatch(html, /Goal completed/);
  assert.doesNotMatch(html, /1 check/);
});

