// Shared data model and display parsers for Pi Agent Desktop's built-in /goal mode.
// Client-safe (no Node/SDK runtime imports) so both lib/goal-extension.ts and
// React components share one source of truth for constants, formatting, and parsing.

export const GOAL_ENTRY_TYPE = "pi-web:goal";
export const GOAL_REMINDER_MESSAGE_TYPE = "pi-web:goal-reminder";
export const GOAL_STATUS_MESSAGE_TYPE = "pi-web:goal-status";
export const GOAL_WIDGET_KEY = "pi-goal";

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

export interface ActiveGoalSnapshot extends GoalRecord {
  status: "active";
  waitingForHelpers?: boolean;
}

export interface ActiveGoalDisplay {
  id?: string;
  objective: string;
  startedAt?: number;
  elapsedText?: string;
  continuations: number;
  waitingForHelpers: boolean;
}

export interface GoalStatusHistoryItem {
  id?: string;
  status: "completed" | "cancelled";
  objective: string;
  durationMs?: number;
  durationText?: string;
  detail?: string;
}

export interface GoalStatusViewData {
  active: {
    objective: string;
    startedAt?: number;
    continuations: number;
    elapsedMs?: number;
    elapsedText?: string;
  } | null;
  history: GoalStatusHistoryItem[];
  timestamp?: number;
}

export interface GoalReminderViewData {
  goalId?: string;
  continuation?: number;
  elapsedMs?: number;
  elapsedText?: string;
  objective?: string;
  bodyText: string;
}

export interface GoalToolViewData {
  kind: "complete" | "cancel";
  status: "pending" | "aborted" | "error" | "noop" | "completed" | "cancelled";
  objective?: string;
  summary?: string;
  evidence: string[];
  reason?: string;
  durationMs?: number;
  continuations?: number;
  errorText?: string;
}

export function isGoalStatus(value: unknown): value is GoalStatus {
  return value === "active" || value === "completed" || value === "cancelled";
}

export function isGoalToolName(toolName: string): toolName is (typeof GOAL_TOOL_NAMES)[number] {
  return toolName === COMPLETE_GOAL_TOOL_NAME || toolName === CANCEL_GOAL_TOOL_NAME;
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

export function parseGoalRecord(data: unknown): GoalRecord | null {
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

export function normalizeActiveGoal(value: unknown): ActiveGoalSnapshot | null {
  const record = parseGoalRecord(value);
  if (!record || record.status !== "active") return null;
  const waitingForHelpers = (value as Record<string, unknown>).waitingForHelpers === true;
  return {
    ...record,
    status: "active",
    ...(waitingForHelpers ? { waitingForHelpers: true } : {}),
  };
}

export function activeGoalToDisplay(goal: ActiveGoalSnapshot): ActiveGoalDisplay {
  return {
    id: goal.id,
    objective: goal.objective,
    startedAt: goal.startedAt,
    continuations: goal.continuations,
    waitingForHelpers: goal.waitingForHelpers === true,
  };
}

const ELAPSED_TOKEN_RE = /^(?:\d+h\s+\d+m|\d+m\s+\d+s|\d+s)$/;
const CONTINUATION_TOKEN_RE = /^continuation #(\d+)$/i;
const WIDGET_CANCEL_SUFFIX_RE = /\s+\(\/goal-cancel to stop\)$/;

/**
 * Strictly parses lines produced by `formatGoalWidgetLines()` so a built-in
 * `pi-goal` widget can fall back to the native ActiveGoalBar even before live
 * `activeGoal` state arrives, without hijacking unrelated third-party widgets.
 */
export function parseGoalWidgetLines(lines: readonly string[]): ActiveGoalDisplay | null {
  if (lines.length < 2) return null;
  const headerLine = lines[0]?.trim() ?? "";
  const objectiveLine = lines[1]?.trim() ?? "";
  if (!headerLine.startsWith("Active Goal")) return null;
  if (!WIDGET_CANCEL_SUFFIX_RE.test(objectiveLine)) return null;

  const objective = objectiveLine.replace(WIDGET_CANCEL_SUFFIX_RE, "").trim();
  if (!objective) return null;

  const parts = headerLine.split(" · ").map((part) => part.trim()).filter(Boolean);
  if (parts[0] !== "Active Goal") return null;

  let elapsedText: string | undefined;
  let continuations = 0;
  let waitingForHelpers = false;

  for (const part of parts.slice(1)) {
    if (!elapsedText && ELAPSED_TOKEN_RE.test(part)) {
      elapsedText = part;
      continue;
    }
    const contMatch = CONTINUATION_TOKEN_RE.exec(part);
    if (contMatch) {
      continuations = Math.max(0, Number(contMatch[1]) || 0);
      continue;
    }
    if (part.toLowerCase() === "waiting for helpers") {
      waitingForHelpers = true;
    }
  }

  return {
    objective,
    ...(elapsedText ? { elapsedText } : {}),
    continuations,
    waitingForHelpers,
  };
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => (
      Boolean(block)
      && typeof block === "object"
      && (block as { type?: unknown }).type === "text"
      && typeof (block as { text?: unknown }).text === "string"
    ))
    .map((block) => block.text)
    .join("\n");
}

function mapHistoryRecord(item: GoalRecord): GoalStatusHistoryItem | null {
  if (item.status === "active") return null;
  const endMs = item.completedAt ?? item.cancelledAt ?? item.startedAt;
  const durationMs = Math.max(0, endMs - item.startedAt);
  const detail = item.status === "completed" ? item.summary : item.cancelReason;
  return {
    id: item.id,
    status: item.status,
    objective: item.objective,
    durationMs,
    ...(detail ? { detail } : {}),
  };
}

/**
 * Parses both structured (`details`) and legacy markdown-only `pi-web:goal-status`
 * messages so snapshots from older sessions render cleanly too.
 */
export function parseGoalStatusMessage(message: {
  content: unknown;
  details?: unknown;
  timestamp?: number;
}): GoalStatusViewData | null {
  if (message.details && typeof message.details === "object") {
    const raw = message.details as Record<string, unknown>;
    if ("active" in raw && Array.isArray(raw.history)) {
      const timestamp = typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp)
        ? raw.timestamp
        : (typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : undefined);
      const activeRecord = raw.active ? parseGoalRecord(raw.active) : null;
      const active = activeRecord && activeRecord.status === "active"
        ? {
            objective: activeRecord.objective,
            startedAt: activeRecord.startedAt,
            continuations: activeRecord.continuations,
            ...(timestamp !== undefined ? { elapsedMs: Math.max(0, timestamp - activeRecord.startedAt) } : {}),
          }
        : null;
      const history = raw.history
        .map(parseGoalRecord)
        .filter((item): item is GoalRecord => item !== null && item.status !== "active")
        .slice(-5)
        .reverse()
        .map(mapHistoryRecord)
        .filter((item): item is GoalStatusHistoryItem => item !== null);
      return { active, history, ...(timestamp !== undefined ? { timestamp } : {}) };
    }
  }

  const text = extractTextContent(message.content).replace(/\r\n/g, "\n").trim();
  if (!text) return null;

  const lines = text.split("\n");
  let active: GoalStatusViewData["active"] = null;
  let recognizedIdle = false;
  const history: GoalStatusHistoryItem[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const activeHeader = /^\*\*Active Goal\*\*\s*\(([^)]+)\)$/.exec(line);
    if (activeHeader) {
      const metaParts = activeHeader[1].split(",").map((part) => part.trim());
      const elapsedText = metaParts[0] || undefined;
      let continuations = 0;
      for (const part of metaParts.slice(1)) {
        const contMatch = CONTINUATION_TOKEN_RE.exec(part);
        if (contMatch) continuations = Math.max(0, Number(contMatch[1]) || 0);
      }
      const objectiveLines: string[] = [];
      let cursor = i + 1;
      while (cursor < lines.length && lines[cursor].trim().startsWith(">")) {
        objectiveLines.push(lines[cursor].trim().replace(/^>\s?/, ""));
        cursor += 1;
      }
      const objective = objectiveLines.join("\n").trim();
      if (objective) {
        active = {
          objective,
          continuations,
          ...(elapsedText ? { elapsedText } : {}),
        };
      }
      i = cursor - 1;
      continue;
    }

    if (line === "No active goal on this branch.") {
      recognizedIdle = true;
      continue;
    }

    const historyMatch = /^-\s+\[(Completed|Cancelled)\s+·\s+([^\]]+)\]\s+(.+)$/.exec(line);
    if (historyMatch) {
      const status = historyMatch[1] === "Completed" ? "completed" : "cancelled";
      const durationText = historyMatch[2].trim();
      const rest = historyMatch[3].trim();
      const splitIdx = rest.indexOf(" — ");
      const objective = (splitIdx >= 0 ? rest.slice(0, splitIdx) : rest).trim();
      const detail = splitIdx >= 0 ? rest.slice(splitIdx + 3).trim() : undefined;
      if (objective) {
        history.push({
          status,
          objective,
          durationText,
          ...(detail ? { detail } : {}),
        });
      }
    }
  }

  if (!active && !recognizedIdle && history.length === 0) return null;
  return {
    active,
    history,
    ...(typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? { timestamp: message.timestamp } : {}),
  };
}

const REMINDER_HEADER_RE = /^\[Goal Mode Stop Hook\s+[—-]\s+continuation #(\d+),\s+elapsed ([^\]]+)\]\s*$/i;
const REMINDER_OBJECTIVE_RE = /^Original goal request:\s*(.+)$/;

/**
 * Parses both structured (`details`) and legacy v1.1.5 `pi-web:goal-reminder`
 * messages into clean display metadata plus human-readable checklist text.
 */
export function parseGoalReminderMessage(message: {
  content: unknown;
  details?: unknown;
}): GoalReminderViewData {
  const rawText = extractTextContent(message.content).replace(/\r\n/g, "\n").trim();
  const rawDetails = message.details && typeof message.details === "object"
    ? (message.details as Record<string, unknown>)
    : null;

  let goalId = typeof rawDetails?.goalId === "string" && rawDetails.goalId ? rawDetails.goalId : undefined;
  let continuation = typeof rawDetails?.continuation === "number" && Number.isFinite(rawDetails.continuation) && rawDetails.continuation > 0
    ? Math.floor(rawDetails.continuation)
    : undefined;
  const elapsedMs = typeof rawDetails?.elapsedMs === "number" && Number.isFinite(rawDetails.elapsedMs) && rawDetails.elapsedMs >= 0
    ? rawDetails.elapsedMs
    : undefined;
  let elapsedText = elapsedMs !== undefined ? formatGoalElapsed(elapsedMs) : undefined;
  let objective = typeof rawDetails?.objective === "string" && rawDetails.objective.trim()
    ? rawDetails.objective.trim()
    : undefined;

  const lines = rawText ? rawText.split("\n") : [];
  const cleanedLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    const headerMatch = REMINDER_HEADER_RE.exec(trimmed);
    if (headerMatch) {
      if (continuation === undefined) {
        const parsed = Number(headerMatch[1]);
        if (Number.isFinite(parsed) && parsed > 0) continuation = Math.floor(parsed);
      }
      if (!elapsedText && headerMatch[2]) elapsedText = headerMatch[2].trim();
      continue;
    }
    const objMatch = REMINDER_OBJECTIVE_RE.exec(trimmed);
    if (objMatch) {
      if (!objective && objMatch[1].trim()) objective = objMatch[1].trim();
      continue;
    }
    cleanedLines.push(line);
  }

  // Collapse leading/duplicate blank lines left after stripping the header & objective lines.
  const bodyText = cleanedLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!goalId) goalId = undefined;

  return {
    ...(goalId ? { goalId } : {}),
    ...(continuation !== undefined ? { continuation } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(elapsedText ? { elapsedText } : {}),
    ...(objective ? { objective } : {}),
    bodyText: bodyText || rawText,
  };
}

export interface GoalToolResultLike {
  content?: unknown;
  details?: unknown;
  isError?: boolean;
}

export function parseGoalToolCall(args: {
  toolName: string;
  input?: unknown;
  result?: GoalToolResultLike;
  pending?: boolean;
  aborted?: boolean;
}): GoalToolViewData | null {
  if (!isGoalToolName(args.toolName)) return null;
  const kind: "complete" | "cancel" = args.toolName === COMPLETE_GOAL_TOOL_NAME ? "complete" : "cancel";
  const inputObj = args.input && typeof args.input === "object" ? (args.input as Record<string, unknown>) : null;
  const detailsRecord = parseGoalRecord(args.result?.details);
  const detailsStatus = args.result?.details && typeof args.result.details === "object"
    ? (args.result.details as Record<string, unknown>).status
    : undefined;

  const inputSummary = typeof inputObj?.summary === "string" && inputObj.summary.trim()
    ? inputObj.summary.trim()
    : undefined;
  const inputEvidence = Array.isArray(inputObj?.evidence)
    ? inputObj.evidence.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
    : [];
  const inputReason = typeof inputObj?.reason === "string" && inputObj.reason.trim()
    ? inputObj.reason.trim()
    : undefined;

  const summary = detailsRecord?.summary ?? inputSummary;
  const evidence = detailsRecord?.evidence ?? inputEvidence;
  const reason = detailsRecord?.cancelReason ?? inputReason;
  const objective = detailsRecord?.objective;
  const continuations = detailsRecord?.continuations;

  let durationMs: number | undefined;
  if (detailsRecord) {
    const endMs = kind === "complete" ? detailsRecord.completedAt : detailsRecord.cancelledAt;
    if (typeof endMs === "number" && Number.isFinite(endMs) && endMs >= detailsRecord.startedAt) {
      durationMs = endMs - detailsRecord.startedAt;
    }
  }

  let status: GoalToolViewData["status"];
  if (args.result?.isError) {
    status = "error";
  } else if (args.aborted) {
    status = "aborted";
  } else if (args.pending || !args.result) {
    status = "pending";
  } else if (detailsStatus === "no_active_goal") {
    status = "noop";
  } else {
    status = kind === "complete" ? "completed" : "cancelled";
  }

  const rawResultText = args.result ? extractTextContent(args.result.content).trim() : "";
  const errorText = (status === "error" || status === "noop") && rawResultText ? rawResultText : undefined;

  return {
    kind,
    status,
    ...(objective ? { objective } : {}),
    ...(summary ? { summary } : {}),
    evidence,
    ...(reason ? { reason } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(continuations !== undefined ? { continuations } : {}),
    ...(errorText ? { errorText } : {}),
  };
}
