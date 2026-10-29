import { getToolNamesForPreset } from "../tool-presets";
import { isBlockingExtensionUiRequest } from "../browser-notifications";
import type { ExtensionUiRequest } from "../types";
import type { MessageParams, RunErrorCode, RunStatus, RunTrigger, ScheduledTask } from "./types";

/** Custom session entry that marks a session as the output of a scheduled run. */
export const SCHEDULED_RUN_ENTRY_TYPE = "pi-web:scheduled-run";

/** What the runner needs from an AgentSessionWrapper; tests substitute a stub. */
export interface RunnerSession {
  send(command: Record<string, unknown>): Promise<unknown>;
  onEvent(listener: (event: Record<string, unknown>) => void): () => void;
  inner: { sessionManager: { appendCustomEntry(customType: string, data: unknown): unknown } };
}

export interface RunnerDeps {
  startSession(
    cwd: string,
    options: {
      toolNames: string[];
      initialModel?: { provider: string; modelId: string };
      thinkingLevel?: string;
      allowInitialModelFallback: boolean;
    },
  ): Promise<{ session: RunnerSession; sessionId: string }>;
  now(): Date;
  /** Override of task.maxDurationMin, for tests. */
  durationMs?: number;
  /** How long to wait for the run to wind down after an abort. */
  abortGraceMs?: number;
}

export interface RunOutcome {
  status: Extract<RunStatus, "succeeded" | "failed" | "aborted">;
  error?: string;
  errorCode?: RunErrorCode;
  errorParams?: MessageParams;
  sessionId?: string;
  /** False when the failure says nothing about the task itself. */
  countsAsFailure: boolean;
}

const DEFAULT_ABORT_GRACE_MS = 30_000;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function runSessionName(task: ScheduledTask, at: Date): string {
  return `${task.name} · ${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Run one task in a brand-new session and report how it ended.
 *
 * `onSessionReady` fires as soon as the session exists, so the caller can show
 * the run (and link to its session) while it is still going.
 */
export async function executeRun(
  task: ScheduledTask,
  info: { runId: string; trigger: RunTrigger; scheduledFor?: string },
  deps: RunnerDeps,
  onSessionReady?: (sessionId: string) => void,
  /** Called once for each extension dialog that blocks the run until someone answers it. */
  onAttention?: () => void,
): Promise<RunOutcome> {
  const toolNames = getToolNamesForPreset(task.toolPreset) ?? [];
  let sessionId: string | undefined;
  let unsubscribe: (() => void) | undefined;
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;

  let activeSession: RunnerSession | undefined;
  let timedOut = false;
  const timeoutOutcome = (): RunOutcome => ({
    status: "aborted",
    error: `Stopped after reaching the ${task.maxDurationMin} minute limit`,
    errorCode: "time-limit",
    errorParams: { minutes: task.maxDurationMin },
    ...(sessionId ? { sessionId } : {}),
    countsAsFailure: true,
  });
  const deadline = new Promise<RunOutcome>((resolve) => {
    abortTimer = setTimeout(() => {
      timedOut = true;
      if (!activeSession) { resolve(timeoutOutcome()); return; }
      void activeSession.send({ type: "abort" }).catch(() => undefined);
      graceTimer = setTimeout(() => resolve(timeoutOutcome()), deps.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS);
    }, deps.durationMs ?? task.maxDurationMin * 60_000);
  });

  const run = async (): Promise<RunOutcome> => {
    try {
      const started = await deps.startSession(task.cwd, {
        toolNames,
        ...(task.model ? { initialModel: task.model } : {}),
        ...(task.thinkingLevel ? { thinkingLevel: task.thinkingLevel } : {}),
        allowInitialModelFallback: true,
      });
      const { session } = started;
      sessionId = started.sessionId;
      activeSession = session;
      if (timedOut) {
        await session.send({ type: "abort" }).catch(() => undefined);
        return timeoutOutcome();
      }

      session.inner.sessionManager.appendCustomEntry(SCHEDULED_RUN_ENTRY_TYPE, {
        version: 1,
        taskId: task.id,
        runId: info.runId,
        taskName: task.name,
        trigger: info.trigger,
        ...(info.scheduledFor ? { scheduledFor: info.scheduledFor } : {}),
      });
      // A missing title only costs a less readable sidebar row.
      await session.send({ type: "set_session_name", name: runSessionName(task, deps.now()) }).catch(() => undefined);
      if (timedOut) return timeoutOutcome();
      onSessionReady?.(sessionId);

      let resolveDone!: () => void;
      const promptDone = new Promise<void>((resolve) => { resolveDone = resolve; });
      let lastAssistant: Record<string, unknown> | undefined;
      let promptError: string | undefined;
      const askedFor = new Set<string>();
      unsubscribe = session.onEvent((event) => {
        if (event.type === "extension_ui_request") {
          const request = event as unknown as ExtensionUiRequest;
          if (isBlockingExtensionUiRequest(request) && !askedFor.has(request.id)) {
            askedFor.add(request.id);
            onAttention?.();
          }
        } else if (event.type === "message_end") {
          const message = event.message as Record<string, unknown> | undefined;
          if (message?.role === "assistant") lastAssistant = message;
        } else if (event.type === "prompt_error") {
          promptError = typeof event.errorMessage === "string" ? event.errorMessage : "Prompt failed";
        } else if (event.type === "prompt_done") {
          resolveDone();
        }
      });

      // send() resolves once the prompt is accepted; the run itself ends with prompt_done.
      await session.send({ type: "prompt", message: task.prompt });

      if (timedOut) {
        await session.send({ type: "abort" }).catch(() => undefined);
        return timeoutOutcome();
      }
      await promptDone;
      if (timedOut) return timeoutOutcome();
      if (promptError) return { status: "failed", error: promptError, sessionId, countsAsFailure: true };
      const stopReason = lastAssistant?.stopReason;
      if (stopReason === "error") {
        const message = typeof lastAssistant?.errorMessage === "string" ? lastAssistant.errorMessage : "Model request failed";
        return { status: "failed", error: message, sessionId, countsAsFailure: true };
      }
      if (stopReason === "aborted") {
        return { status: "aborted", error: "Stopped by the user", errorCode: "stopped", sessionId, countsAsFailure: false };
      }
      return { status: "succeeded", sessionId, countsAsFailure: false };
    } catch (error) {
      return timedOut ? timeoutOutcome() : { status: "failed", error: errorText(error), ...(sessionId ? { sessionId } : {}), countsAsFailure: true };
    }
  };

  try {
    return await Promise.race([run(), deadline]);
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
    if (graceTimer) clearTimeout(graceTimer);
    unsubscribe?.();
  }
}
