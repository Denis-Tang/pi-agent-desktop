import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "../hooks/useI18n";
import { ActiveGoalBar } from "../components/ActiveGoalBar";
import { MessageView } from "../components/MessageView";
import {
  CANCEL_GOAL_TOOL_NAME,
  COMPLETE_GOAL_TOOL_NAME,
  GOAL_REMINDER_MESSAGE_TYPE,
  GOAL_STATUS_MESSAGE_TYPE,
} from "../lib/goal-display";
import type { AgentMessage, ToolResultMessage } from "../lib/types";

const NOW = 1_766_750_000_000;

const ACTIVE_GOAL = {
  id: "goal-active-1",
  objective: "优化目标模式（/goal）界面设计：重构输入框上方状态栏、/goal 状态卡片、续跑核验条与 complete_goal / cancel_goal 工具卡片，并在深浅色与窄屏下验证布局。",
  status: "active" as const,
  startedAt: NOW - 145_000,
  continuations: 2,
  waitingForHelpers: true,
};

const PAST_COMPLETED = {
  id: "goal-past-1",
  objective: "清理后台命令完成卡片并补充 E2E 回归测试",
  status: "completed" as const,
  startedAt: NOW - 600_000,
  completedAt: NOW - 480_000,
  continuations: 1,
  summary: "已改用紧凑折叠卡片渲染后台命令结果，并通过单元测试",
};

const PAST_CANCELLED = {
  id: "goal-past-2",
  objective: "尝试在顶栏加入全局目标计数器",
  status: "cancelled" as const,
  startedAt: NOW - 900_000,
  cancelledAt: NOW - 862_000,
  continuations: 0,
  cancelReason: "用户要求保持顶栏简洁，仅优化目标相关界面",
};

const MESSAGES: AgentMessage[] = [
  {
    role: "custom",
    customType: GOAL_STATUS_MESSAGE_TYPE,
    content: "",
    display: true,
    details: {
      active: ACTIVE_GOAL,
      history: [PAST_CANCELLED, PAST_COMPLETED, ACTIVE_GOAL],
      timestamp: NOW,
    },
    timestamp: NOW - 60_000,
  },
  {
    role: "custom",
    customType: GOAL_STATUS_MESSAGE_TYPE,
    content: "No active goal on this branch.\nStart one with `/goal <objective>` (include explicit, verifiable completion criteria).",
    display: true,
    details: {
      active: null,
      history: [],
      timestamp: NOW - 55_000,
    },
    timestamp: NOW - 55_000,
  },
  {
    role: "custom",
    customType: GOAL_REMINDER_MESSAGE_TYPE,
    content: [
      "[Goal Mode Stop Hook — continuation #1, elapsed 1m 12s]",
      "Your previous turn attempted to conclude, but the active `/goal` has not been marked complete or cancelled yet.",
      "",
      `Original goal request: ${ACTIVE_GOAL.objective}`,
      "",
      "Before finishing, audit your work thoroughly:",
      "1. Re-read the original goal request and verify every deliverable.",
      "2. Run typecheck, lint, unit tests, and E2E checks.",
    ].join("\n"),
    display: false,
    details: {
      goalId: ACTIVE_GOAL.id,
      continuation: 1,
      elapsedMs: 72_000,
      objective: ACTIVE_GOAL.objective,
    },
    timestamp: NOW - 30_000,
  },
  {
    role: "assistant",
    model: "fixture-model",
    provider: "fixture",
    content: [
      {
        type: "toolCall",
        toolCallId: "goal-complete-ok",
        toolName: COMPLETE_GOAL_TOOL_NAME,
        input: {
          summary: "已完成目标模式全套原生界面重构并通过深浅色与窄屏验证",
          evidence: [
            "components/ActiveGoalBar.tsx: 替换原始等宽 pi-goal 面板，支持展开完整目标、实时计时与一键取消",
            "components/GoalMessageView.tsx & GoalToolView.tsx: 渲染结构化状态卡、安静续跑核验条与验证依据清单",
            "npm test & node e2e/goal-ui.mjs: 全部通过，深浅色及 390px 宽度无溢出",
          ],
        },
      },
      {
        type: "toolCall",
        toolCallId: "goal-cancel-ok",
        toolName: CANCEL_GOAL_TOOL_NAME,
        input: {
          reason: "需求范围调整，已按要求取消旧目标",
        },
      },
      {
        type: "toolCall",
        toolCallId: "goal-complete-err",
        toolName: COMPLETE_GOAL_TOOL_NAME,
        input: {
          summary: "Stale completion attempt",
          evidence: ["old check"],
        },
      },
    ],
    timestamp: NOW - 5_000,
  },
];

const TOOL_RESULTS = new Map<string, ToolResultMessage>([
  [
    "goal-complete-ok",
    {
      role: "toolResult",
      toolCallId: "goal-complete-ok",
      toolName: COMPLETE_GOAL_TOOL_NAME,
      content: [{ type: "text", text: "Goal marked complete (2m 25s, 3 evidence items). Present your final verified summary to the user." }],
      details: {
        ...ACTIVE_GOAL,
        status: "completed",
        completedAt: NOW,
        summary: "已完成目标模式全套原生界面重构并通过深浅色与窄屏验证",
        evidence: [
          "components/ActiveGoalBar.tsx: 替换原始等宽 pi-goal 面板，支持展开完整目标、实时计时与一键取消",
          "components/GoalMessageView.tsx & GoalToolView.tsx: 渲染结构化状态卡、安静续跑核验条与验证依据清单",
          "npm test & node e2e/goal-ui.mjs: 全部通过，深浅色及 390px 宽度无溢出",
        ],
      },
      isError: false,
      timestamp: NOW,
    },
  ],
  [
    "goal-cancel-ok",
    {
      role: "toolResult",
      toolCallId: "goal-cancel-ok",
      toolName: CANCEL_GOAL_TOOL_NAME,
      content: [{ type: "text", text: "Goal cancelled (需求范围调整，已按要求取消旧目标). You may now conclude your turn normally." }],
      details: {
        ...PAST_CANCELLED,
        cancelReason: "需求范围调整，已按要求取消旧目标",
      },
      isError: false,
      timestamp: NOW - 4_000,
    },
  ],
  [
    "goal-complete-err",
    {
      role: "toolResult",
      toolCallId: "goal-complete-err",
      toolName: COMPLETE_GOAL_TOOL_NAME,
      content: [{ type: "text", text: "The active goal changed during this request. No goal was modified; use the current objective." }],
      details: { status: "stale_goal" },
      isError: true,
      timestamp: NOW - 3_000,
    },
  ],
]);

function GoalUiFixture() {
  const [activeGoal, setActiveGoal] = useState<typeof ACTIVE_GOAL | null>(ACTIVE_GOAL);
  const [cancelledCount, setCancelledCount] = useState(0);

  return (
    <I18nProvider>
      <div
        className="chat-window"
        style={{
          minHeight: "100vh",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "20px 16px 16px",
          boxSizing: "border-box",
        }}
      >
        <main style={{ width: "100%", maxWidth: 820, margin: "0 auto", flex: "1 1 auto" }}>
          {MESSAGES.map((message, index) => (
            <MessageView key={index} message={message} toolResults={TOOL_RESULTS} />
          ))}
        </main>

        <footer style={{ width: "100%", maxWidth: 820, margin: "12px auto 0" }}>
          <div data-cancelled-count={cancelledCount} style={{ marginBottom: 8 }}>
            {activeGoal && (
              <ActiveGoalBar
                goal={{
                  id: activeGoal.id,
                  objective: activeGoal.objective,
                  startedAt: activeGoal.startedAt,
                  continuations: activeGoal.continuations,
                  waitingForHelpers: activeGoal.waitingForHelpers,
                }}
                running
                nowMs={NOW}
                onCancel={() => {
                  setCancelledCount((n) => n + 1);
                  setActiveGoal(null);
                }}
              />
            )}
          </div>
          <div className="chat-composer" style={{ minHeight: 58, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span style={{ color: "var(--text-dim)", fontSize: "var(--fs-small)", paddingLeft: 8 }}>
              Type a message or /goal…
            </span>
          </div>
        </footer>
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById("root")!).render(<GoalUiFixture />);
