import { randomUUID } from "node:crypto";
import {
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  type InlineExtension,
  type LoadExtensionsResult,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Built-in local /goal extension for Pi Agent Desktop.
// Mirrors Antigravity's goal mode using standard Pi extension primitives:
//   - /goal <objective>: records an active goal on the session branch and starts work
//   - /goal (no args): shows active goal and goal history on the current branch
//   - /goal-cancel: cancels the active goal immediately
//   - complete_goal / cancel_goal tools (defaultActive: false; activated only while a goal is active)
//   - agent_before_settle stop hook: intercepts premature stops, reminds the agent
//     of elapsed time, continuation count, and the original objective, and requires
//     evidence-based verification before settling (while waiting for running helpers
//     and respecting Abort/Error outcomes).

export const GOAL_EXTENSION_NAME = "pi-web-goal";
export const GOAL_EXTENSION_PATH = `<inline:${GOAL_EXTENSION_NAME}>`;
export const GOAL_ENTRY_TYPE = "pi-web:goal";
export const GOAL_REMINDER_MESSAGE_TYPE = "pi-web:goal-reminder";
export const GOAL_STATUS_MESSAGE_TYPE = "pi-web:goal-status";
export const GOAL_WIDGET_KEY = "pi-goal";
export const GOAL_PROMPT_SECTION = "goal";

export const COMPLETE_GOAL_TOOL_NAME = "complete_goal";
export const CANCEL_GOAL_TOOL_NAME = "cancel_goal";
export const GOAL_TOOL_NAMES = [COMPLETE_GOAL_TOOL_NAME, CANCEL_GOAL_TOOL_NAME] as const;

export type GoalStatus = "active" | "completed" | "cancelled";

export interface GoalRecord {
  id: string;
  objective: string;
  status: GoalStatus;
  startedAt: number;
  continuations: number;
  completedAt?: number;
  cancelledAt?: number;
  summary?: string;
  evidence?: string[];
  cancelReason?: string;
}

export interface GoalBranchState {
  active: GoalRecord | null;
  history: GoalRecord[];
}

export interface GoalExtensionOptions {
  /** Return true when background shells or subagents are still running for this session. */
  hasPendingHelpers?: (ctx: ExtensionContext) => boolean;
  /** Clock override for deterministic tests. */
  now?: () => number;
}

function isGoalStatus(value: unknown): value is GoalStatus {
  return value === "active" || value === "completed" || value === "cancelled";
}

function parseGoalRecord(data: unknown): GoalRecord | null {
  if (!data || typeof data !== "object") return null;
  const raw = data as Record<string, unknown>;
  if (
    typeof raw.id !== "string"
    || !raw.id
    || typeof raw.objective !== "string"
    || !raw.objective.trim()
    || !isGoalStatus(raw.status)
    || typeof raw.startedAt !== "number"
    || !Number.isFinite(raw.startedAt)
  ) {
    return null;
  }
  const continuations = typeof raw.continuations === "number" && Number.isFinite(raw.continuations) && raw.continuations >= 0
    ? Math.floor(raw.continuations)
    : 0;
  const evidence = Array.isArray(raw.evidence)
    ? raw.evidence.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : undefined;
  return {
    id: raw.id,
    objective: raw.objective,
    status: raw.status,
    startedAt: raw.startedAt,
    continuations,
    ...(typeof raw.completedAt === "number" && Number.isFinite(raw.completedAt) ? { completedAt: raw.completedAt } : {}),
    ...(typeof raw.cancelledAt === "number" && Number.isFinite(raw.cancelledAt) ? { cancelledAt: raw.cancelledAt } : {}),
    ...(typeof raw.summary === "string" && raw.summary.trim() ? { summary: raw.summary.trim() } : {}),
    ...(evidence && evidence.length > 0 ? { evidence } : {}),
    ...(typeof raw.cancelReason === "string" && raw.cancelReason.trim() ? { cancelReason: raw.cancelReason.trim() } : {}),
  };
}

/** Reconstruct active goal and goal history along the current session branch. */
export function reconstructGoalState(entries: readonly SessionEntry[]): GoalBranchState {
  const byId = new Map<string, GoalRecord>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== GOAL_ENTRY_TYPE) continue;
    const record = parseGoalRecord(entry.data);
    if (!record) continue;
    byId.set(record.id, record);
  }
  const history = Array.from(byId.values());
  let active: GoalRecord | null = null;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i].status === "active") {
      active = history[i];
      break;
    }
  }
  return { active, history };
}

export function formatGoalElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function summarizeObjective(objective: string, maxChars = 120): string {
  const oneLine = objective.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, maxChars - 1)}…`;
}

export function formatGoalWidgetLines(
  goal: GoalRecord,
  nowMs: number,
  options?: { waitingForHelpers?: boolean },
): string[] {
  const elapsed = formatGoalElapsed(nowMs - goal.startedAt);
  const parts = [`Active Goal`, elapsed];
  if (goal.continuations > 0) parts.push(`continuation #${goal.continuations}`);
  if (options?.waitingForHelpers) parts.push("waiting for helpers");
  return [
    parts.join(" · "),
    `${summarizeObjective(goal.objective)}  (/goal-cancel to stop)`,
  ];
}

export function formatGoalStatusMessage(state: GoalBranchState, nowMs: number): string {
  const lines: string[] = [];
  if (state.active) {
    const elapsed = formatGoalElapsed(nowMs - state.active.startedAt);
    lines.push(
      `**Active Goal** (${elapsed}${state.active.continuations > 0 ? `, continuation #${state.active.continuations}` : ""})`,
    );
    lines.push(`> ${state.active.objective}`);
    lines.push("");
    lines.push("Run `/goal-cancel` or ask the agent to cancel to stop this goal. Starting a new `/goal <objective>` replaces it.");
  } else {
    lines.push("No active goal on this branch.");
    lines.push("Start one with `/goal <objective>` (include explicit, verifiable completion criteria).");
  }

  const past = state.history.filter((item) => item.status !== "active");
  if (past.length > 0) {
    lines.push("");
    lines.push("**Earlier goals on this branch**");
    for (const item of past.slice(-5).reverse()) {
      const label = item.status === "completed" ? "Completed" : "Cancelled";
      const endMs = item.completedAt ?? item.cancelledAt ?? item.startedAt;
      const duration = formatGoalElapsed(endMs - item.startedAt);
      const detail = item.status === "completed"
        ? item.summary ? ` — ${summarizeObjective(item.summary, 100)}` : ""
        : item.cancelReason ? ` — ${summarizeObjective(item.cancelReason, 100)}` : "";
      lines.push(`- [${label} · ${duration}] ${summarizeObjective(item.objective, 100)}${detail}`);
    }
  }
  return lines.join("\n");
}

export function buildGoalPromptSection(goal: GoalRecord, nowMs: number): string {
  const elapsed = formatGoalElapsed(nowMs - goal.startedAt);
  return [
    "You are currently running in Goal Mode (`/goal`). This task is intended to run autonomously over a long horizon without asking for intermediate confirmation until every deliverable is verified complete.",
    "",
    `Active objective: ${goal.objective}`,
    `Elapsed time: ${elapsed} | Continuations so far: ${goal.continuations}`,
    "",
    "Rules while Goal Mode is active:",
    "- Keep working, verifying, and fixing until every deliverable in the objective is confirmed against concrete evidence (file contents, test results, build logs, or command output). Do not assume effort equals completion.",
    `- Call \`${COMPLETE_GOAL_TOOL_NAME}\` with a concise summary and concrete evidence items ONLY after every deliverable is verified. Attempting to finish without calling \`${COMPLETE_GOAL_TOOL_NAME}\` will be intercepted by the goal stop hook.`,
    `- If the user explicitly tells you to stop or cancel the goal (or an unrecoverable external blocker requires user action that cannot be worked around), call \`${CANCEL_GOAL_TOOL_NAME}\` and end your turn normally.`,
    "- Goal mode changes only stopping behavior; normal tool permissions and user approvals still apply.",
  ].join("\n");
}

export function buildGoalAuditReminder(goal: GoalRecord, nowMs: number): string {
  const elapsed = formatGoalElapsed(nowMs - goal.startedAt);
  return [
    `[Goal Mode Stop Hook — continuation #${goal.continuations}, elapsed ${elapsed}]`,
    "Your previous turn attempted to conclude, but the active `/goal` has not been marked complete or cancelled yet.",
    "",
    `Original goal request: ${goal.objective}`,
    "",
    "Before finishing, audit your work thoroughly:",
    "1. Re-read the original goal request and build a checklist of every deliverable and acceptance criterion.",
    "2. Verify each item against real output (actual file contents, executed test suites, build logs, or runtime checks) rather than assuming prior edits succeeded.",
    "3. If anything is missing, untested, failing, or incomplete, continue working and fix it now.",
    `4. When every deliverable is concretely verified, call \`${COMPLETE_GOAL_TOOL_NAME}\` with your summary and evidence list, then give the user a clear final summary.`,
    `5. Only if the user explicitly asked you to stop or cancel the goal, call \`${CANCEL_GOAL_TOOL_NAME}\` and conclude normally.`,
  ].join("\n");
}

function syncGoalTools(pi: ExtensionAPI, active: boolean): void {
  const current = pi.getActiveTools();
  const hasComplete = current.includes(COMPLETE_GOAL_TOOL_NAME);
  const hasCancel = current.includes(CANCEL_GOAL_TOOL_NAME);
  if (active) {
    if (hasComplete && hasCancel) return;
    const next = [...current];
    if (!hasComplete) next.push(COMPLETE_GOAL_TOOL_NAME);
    if (!hasCancel) next.push(CANCEL_GOAL_TOOL_NAME);
    pi.setActiveTools(next);
    return;
  }
  if (!hasComplete && !hasCancel) return;
  pi.setActiveTools(current.filter((name) => name !== COMPLETE_GOAL_TOOL_NAME && name !== CANCEL_GOAL_TOOL_NAME));
}

function updateGoalWidget(
  ctx: ExtensionContext,
  goal: GoalRecord | null,
  nowMs: number,
  options?: { waitingForHelpers?: boolean },
): void {
  if (!ctx.hasUI) return;
  if (!goal) {
    ctx.ui.setWidget(GOAL_WIDGET_KEY, undefined);
    return;
  }
  ctx.ui.setWidget(GOAL_WIDGET_KEY, formatGoalWidgetLines(goal, nowMs, options), { placement: "aboveEditor" });
}

export function createGoalExtension(options: GoalExtensionOptions = {}): InlineExtension {
  const now = options.now ?? (() => Date.now());
  return {
    name: GOAL_EXTENSION_NAME,
    hidden: true,
    replaceable: true,
    factory: (pi) => {
      const readState = (ctx: ExtensionContext): GoalBranchState =>
        reconstructGoalState(ctx.sessionManager.getBranch());
      // Bind lifecycle tools to the objective shown to the model, not to a /goal queued mid-response.
      let requestGoal: { id: string; section: string } | undefined;
      const staleGoalResult = () => ({
        content: [{ type: "text" as const, text: "The active goal changed during this request. No goal was modified; use the current objective." }],
        details: { status: "stale_goal" },
        isError: true,
      });

      pi.registerCommand("goal", {
        description: "Run a long-horizon objective autonomously until verified complete",
        handler: async (rawArgs, ctx) => {
          const objective = rawArgs.trim();
          const timestamp = now();
          const state = readState(ctx);

          if (!objective) {
            updateGoalWidget(ctx, state.active, timestamp);
            pi.sendMessage(
              {
                customType: GOAL_STATUS_MESSAGE_TYPE,
                content: formatGoalStatusMessage(state, timestamp),
                display: true,
              },
              { triggerTurn: false },
            );
            return;
          }

          if (state.active) {
            const replaced: GoalRecord = {
              ...state.active,
              status: "cancelled",
              cancelledAt: timestamp,
              cancelReason: "Replaced by a new /goal.",
            };
            pi.appendEntry(GOAL_ENTRY_TYPE, replaced);
          }

          const nextGoal: GoalRecord = {
            id: randomUUID(),
            objective,
            status: "active",
            startedAt: timestamp,
            continuations: 0,
          };
          pi.appendEntry(GOAL_ENTRY_TYPE, nextGoal);
          syncGoalTools(pi, true);
          updateGoalWidget(ctx, nextGoal, timestamp);

          pi.sendUserMessage(objective, {
            expandPromptTemplates: false,
            ...(ctx.isIdle() ? {} : { deliverAs: "steer" }),
          });
        },
      });

      pi.registerCommand("goal-cancel", {
        description: "Cancel the currently active /goal",
        handler: async (_rawArgs, ctx) => {
          const timestamp = now();
          const state = readState(ctx);
          if (!state.active) {
            syncGoalTools(pi, false);
            updateGoalWidget(ctx, null, timestamp);
            if (ctx.hasUI) ctx.ui.notify("No active goal to cancel.", "info");
            return;
          }
          const cancelled: GoalRecord = {
            ...state.active,
            status: "cancelled",
            cancelledAt: timestamp,
            cancelReason: "Cancelled by user via /goal-cancel.",
          };
          pi.appendEntry(GOAL_ENTRY_TYPE, cancelled);
          syncGoalTools(pi, false);
          updateGoalWidget(ctx, null, timestamp);
          if (ctx.hasUI) ctx.ui.notify("Active goal cancelled.", "info");
        },
      });

      pi.registerTool(defineTool({
        name: COMPLETE_GOAL_TOOL_NAME,
        label: "Complete goal",
        description: "Mark the active /goal as completed ONLY after every deliverable has been verified against concrete evidence.",
        defaultActive: false,
        parameters: Type.Object({
          summary: Type.String({ description: "Concise summary of what was accomplished." }),
          evidence: Type.Array(
            Type.String({ description: "Concrete verification item (file paths, executed tests, build logs, or command output)." }),
            { minItems: 1, description: "At least one verified piece of evidence mapping deliverables to real output." },
          ),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          const timestamp = now();
          const state = readState(ctx);
          if (!state.active) {
            syncGoalTools(pi, false);
            return {
              content: [{ type: "text", text: "No active goal to complete." }],
              details: { status: "no_active_goal" },
            };
          }
          if (state.active.id !== requestGoal?.id) return staleGoalResult();
          const summary = params.summary.trim();
          const evidence = params.evidence.map((item) => item.trim()).filter(Boolean);
          if (!summary || evidence.length === 0) {
            return {
              content: [{ type: "text", text: "Completion rejected: provide a non-empty summary and at least one concrete evidence item." }],
              details: { status: "invalid" },
              isError: true,
            };
          }
          const completed: GoalRecord = {
            ...state.active,
            status: "completed",
            completedAt: timestamp,
            summary,
            evidence,
          };
          pi.appendEntry(GOAL_ENTRY_TYPE, completed);
          syncGoalTools(pi, false);
          updateGoalWidget(ctx, null, timestamp);
          return {
            content: [{
              type: "text",
              text: `Goal marked complete (${formatGoalElapsed(timestamp - completed.startedAt)}, ${evidence.length} evidence item${evidence.length === 1 ? "" : "s"}). Present your final verified summary to the user.`,
            }],
            details: completed,
          };
        },
      }));

      pi.registerTool(defineTool({
        name: CANCEL_GOAL_TOOL_NAME,
        label: "Cancel goal",
        description: "Cancel the active /goal when the user asks to stop or cancel it, or when an unrecoverable blocker prevents completion.",
        defaultActive: false,
        parameters: Type.Object({
          reason: Type.String({ description: "Brief explanation of why the goal is being cancelled." }),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          const timestamp = now();
          const state = readState(ctx);
          if (!state.active) {
            syncGoalTools(pi, false);
            return {
              content: [{ type: "text", text: "No active goal to cancel." }],
              details: { status: "no_active_goal" },
            };
          }
          if (state.active.id !== requestGoal?.id) return staleGoalResult();
          const reason = params.reason.trim() || "Cancelled by request.";
          const cancelled: GoalRecord = {
            ...state.active,
            status: "cancelled",
            cancelledAt: timestamp,
            cancelReason: reason,
          };
          pi.appendEntry(GOAL_ENTRY_TYPE, cancelled);
          syncGoalTools(pi, false);
          updateGoalWidget(ctx, null, timestamp);
          return {
            content: [{
              type: "text",
              text: `Goal cancelled (${reason}). You may now conclude your turn normally.`,
            }],
            details: cancelled,
          };
        },
      }));

      const syncBranchState = (ctx: ExtensionContext) => {
        const state = readState(ctx);
        syncGoalTools(pi, Boolean(state.active));
        updateGoalWidget(ctx, state.active, now());
      };

      pi.on("session_start", (_event, ctx) => {
        syncBranchState(ctx);
      });

      pi.on("session_tree", (_event, ctx) => {
        syncBranchState(ctx);
      });

      pi.on("context_with_system", (event, ctx) => {
        const { active } = readState(ctx);
        if (!active) requestGoal = undefined;
        else if (requestGoal?.id !== active.id) {
          requestGoal = { id: active.id, section: buildGoalPromptSection(active, now()) };
        }

        // A steer can replace the goal without rerunning before_agent_start. Project only
        // the current goal into the provider request, leaving persisted history intact.
        const messages = event.messages.filter((message) => {
          if (message.role !== "custom") return true;
          if (message.customType === GOAL_STATUS_MESSAGE_TYPE) return false;
          if (message.customType !== GOAL_REMINDER_MESSAGE_TYPE) return true;
          const { details } = message;
          return active !== null && details !== null && typeof details === "object"
            && "goalId" in details && details.goalId === active.id;
        });
        for (const message of messages) {
          if (message.role === "system" && message.sections) delete message.sections[GOAL_PROMPT_SECTION];
        }
        if (requestGoal) {
          const sections = { [GOAL_PROMPT_SECTION]: requestGoal.section };
          const head = messages[0];
          if (head?.role === "system") head.sections = { ...head.sections, ...sections };
          else messages.unshift({ role: "system", content: "", sections, timestamp: now() });
        }
        return { messages };
      });

      pi.on("agent_settled", () => {
        requestGoal = undefined;
      });

      pi.on("before_agent_start", (event, ctx) => {
        const timestamp = now();
        const state = readState(ctx);
        if (state.active) {
          syncGoalTools(pi, true);
          event.systemPromptOptions.sections[GOAL_PROMPT_SECTION] = buildGoalPromptSection(state.active, timestamp);
          updateGoalWidget(ctx, state.active, timestamp);
        } else {
          syncGoalTools(pi, false);
          delete event.systemPromptOptions.sections[GOAL_PROMPT_SECTION];
          updateGoalWidget(ctx, null, timestamp);
        }
        return undefined;
      });

      pi.on("agent_before_settle", (event, ctx) => {
        if (event.outcome !== "completed") return undefined;
        if (event.continue || event.context.pendingMessages.length > 0) return undefined;

        const state = readState(ctx);
        if (!state.active) return undefined;

        const timestamp = now();
        if (options.hasPendingHelpers?.(ctx)) {
          updateGoalWidget(ctx, state.active, timestamp, { waitingForHelpers: true });
          return undefined;
        }

        const nextGoal: GoalRecord = {
          ...state.active,
          continuations: state.active.continuations + 1,
        };
        updateGoalWidget(ctx, nextGoal, timestamp);
        return {
          entries: [
            ...event.entries,
            { type: "custom", customType: GOAL_ENTRY_TYPE, data: nextGoal },
            {
              type: "custom_message",
              customType: GOAL_REMINDER_MESSAGE_TYPE,
              content: buildGoalAuditReminder(nextGoal, timestamp),
              display: false,
              details: { goalId: nextGoal.id, continuation: nextGoal.continuations },
            },
          ],
          continue: true,
        };
      });
    },
  };
}

export const GOAL_COMMAND_NAMES = ["goal", "goal-cancel"] as const;

/**
 * Step aside when a user-installed extension (e.g. pi-goal-x) registers `/goal`,
 * `/goal-cancel`, or either goal completion tool, avoiding command/tool conflicts.
 */
export function preferUserGoalExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  const hostIndex = base.extensions.findIndex((extension) => extension.path === GOAL_EXTENSION_PATH);
  if (hostIndex < 0) return base;

  const userOwners = base.extensions.filter((extension, index) => (
    index !== hostIndex
    && (
      GOAL_COMMAND_NAMES.some((commandName) => extension.commands.has(commandName))
      || GOAL_TOOL_NAMES.some((toolName) => extension.tools.has(toolName))
    )
  ));
  if (userOwners.length === 0) return base;

  const ownerPaths = new Set(userOwners.map((extension) => extension.path));
  const matchesConflict = (errorMessage: string, otherPath: string): boolean => (
    GOAL_COMMAND_NAMES.some((commandName) => (
      errorMessage === `Command "/${commandName}" conflicts with ${otherPath}`
      || errorMessage === `Command "${commandName}" conflicts with ${otherPath}`
    ))
    || GOAL_TOOL_NAMES.some((toolName) => errorMessage === `Tool "${toolName}" conflicts with ${otherPath}`)
  );

  return {
    ...base,
    extensions: base.extensions.filter((_, index) => index !== hostIndex),
    errors: base.errors.filter((error) => {
      if (error.path === GOAL_EXTENSION_PATH) {
        return ![...ownerPaths].some((ownerPath) => matchesConflict(error.error, ownerPath));
      }
      if (ownerPaths.has(error.path)) {
        return !matchesConflict(error.error, GOAL_EXTENSION_PATH);
      }
      return true;
    }),
  };
}
