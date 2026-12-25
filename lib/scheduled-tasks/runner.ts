import { getToolNamesForPreset } from "../tool-presets";
import { isBlockingExtensionUiRequest } from "../browser-notifications";
import type { ExtensionUiRequest } from "../types";
import type { MessageParams, RunErrorCode, RunStatus, RunTrigger, ScheduledTask } from "./types";
import { recordUsage } from "../telemetry/store";

/** Custom session entry that marks a session as the output of a scheduled run. */
export const SCHEDULED_RUN_ENTRY_TYPE = "pi-web:scheduled-run";

/** What the runner needs from an AgentSessionWrapper; tests substitute a stub. */
export interface RunnerSession {
  send(command: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  onEvent(listener: (event: Record<string, unknown>) => void): () => void;
  inner: { sessionManager: { appendCustomEntry(customType: string, data: unknown): unknown } };
  /** Closes a session the run no longer needs. */
  destroy?(): void;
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
  recordUsage(info.trigger === "manual" ? "scheduled.run.manual" : "scheduled.run.auto");
  const toolNames = getToolNamesForPreset(task.toolPreset) ?? [];
  let sessionId: string | undefined;
  let unsubscribe: (() => void) | undefined;
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let session: RunnerSession | undefined;
  const promptAbort = new AbortController();
  let stopped = false;

  // The limit covers the whole run: starting the session, naming it and handing
  // over the prompt count too, so a start that never settles still frees its slot.
  let timedOut = false;
  const durationMs = deps.durationMs ?? task.maxDurationMin * 60_000;
  const gaveUp = new Promise<void>((resolve) => {
    abortTimer = setTimeout(() => {
      timedOut = true;
      promptAbort.abort();
      if (!session) return resolve();
      void session.send({ type: "abort" }).catch(() => undefined);
      graceTimer = setTimeout(resolve, deps.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS);
    }, durationMs);
  });
  const timeLimit = (): RunOutcome => ({
    status: "aborted",
    error: `Stopped after reaching the ${task.maxDurationMin} minute limit`,
    errorCode: "time-limit",
    errorParams: { minutes: task.maxDurationMin },
    ...(sessionId ? { sessionId } : {}),
    countsAsFailure: true,
  });
  const stoppedOutcome = (): RunOutcome => ({
    status: "aborted", error: "Stopped by the user", errorCode: "stopped",
    ...(sessionId ? { sessionId } : {}), countsAsFailure: false,
  });

  try {
    const starting = deps.startSession(task.cwd, {
      toolNames,
      ...(task.model ? { initialModel: task.model } : {}),
      ...(task.thinkingLevel ? { thinkingLevel: task.thinkingLevel } : {}),
      allowInitialModelFallback: true,
    });
    const started = await Promise.race([starting, gaveUp.then(() => undefined)]);
    if (!started) {
      // The session may still arrive; nothing will use it, so close it before it does anything.
      starting.then(({ session: late }) => late.destroy?.(), () => undefined);
      return timeLimit();
    }
    session = started.session;
    sessionId = started.sessionId;

    session.inner.sessionManager.appendCustomEntry(SCHEDULED_RUN_ENTRY_TYPE, {
      version: 1,
      taskId: task.id,
      runId: info.runId,
      taskName: task.name,
      trigger: info.trigger,
      ...(info.scheduledFor ? { scheduledFor: info.scheduledFor } : {}),
    });
    // A missing title only costs a less readable sidebar row.
    await Promise.race([
      session.send({ type: "set_session_name", name: runSessionName(task, deps.now()) }).catch(() => undefined),
      gaveUp,
    ]);
    if (timedOut) return timeLimit();

    const runDone = Promise.withResolvers<void>();
    const stopRequested = Promise.withResolvers<void>();
    let promptFinished = false;
    let settled = false;
    const finish = () => {
      settled = true;
      runDone.resolve();
    };
    const stop = () => {
      stopped = true;
      finish();
      stopRequested.resolve();
      promptAbort.abort();
    };
    let lastAssistant: Record<string, unknown> | undefined;
    let promptError: string | undefined;
    /** The last thing said was a complete reply; a queued continuation makes it false again. */
    let replyComplete = false;
    const askedFor = new Set<string>();
    unsubscribe = session.onEvent((event) => {
      if (settled) return;
      if (event.type === "session_stop_requested") {
        // A timeout also sends abort. Its request is not acknowledgement that the run stopped.
        if (!timedOut) stop();
      } else if (event.type === "extension_ui_request") {
        const request = event as unknown as ExtensionUiRequest;
        if (isBlockingExtensionUiRequest(request) && !askedFor.has(request.id)) {
          askedFor.add(request.id);
          onAttention?.();
        }
      } else if (event.type === "message_start") {
        replyComplete = false;
      } else if (event.type === "message_end") {
        const message = event.message as Record<string, unknown> | undefined;
        if (message?.role === "assistant") {
          lastAssistant = message;
          replyComplete = message.stopReason === "stop";
        }
      } else if (event.type === "prompt_error") {
        promptError = typeof event.errorMessage === "string" ? event.errorMessage : "Prompt failed";
      } else if (event.type === "prompt_done" || (event.type === "agent_settled" && promptFinished)) {
        // The SDK can interrupt the initial turn for compaction before prompt_done;
        // only after prompt_done does agent_settled account for a background follow-up.
        if (event.aborted === true) stop();
        else {
          promptFinished = true;
          if (event.subagentsActive !== true) finish();
        }
      } else if (event.type === "session_shutdown" || event.type === "session_ended") {
        // A complete last reply counts if no background work was left. A closed
        // session cannot finish pending background work or a partial reply.
        if (promptFinished || !replyComplete) stop();
        else finish();
      }
    });
    onSessionReady?.(sessionId);
    if (stopped) return stoppedOutcome();

    // Admission is separate from completion: prompt_done may still leave background work.
    // Capture rejection so a late failure after Stop or timeout cannot go unhandled.
    const sendResult = await Promise.race([
      session.send({ type: "prompt", message: task.prompt }, promptAbort.signal).then(
        () => ({ kind: "admitted" as const }),
        (error) => ({ kind: "error" as const, error }),
      ),
      gaveUp.then(() => ({ kind: "timeout" as const })),
      stopRequested.promise.then(() => ({ kind: "stopped" as const })),
    ]);
    if (timedOut) {
      // The abort went out while the prompt was still being admitted, so it may have missed the run.
      if (sendResult.kind === "admitted") void session.send({ type: "abort" }).catch(() => undefined);
      return timeLimit();
    }
    if (stopped) return stoppedOutcome();
    if (sendResult.kind === "error") throw sendResult.error;

    await Promise.race([runDone.promise, gaveUp]);
    if (timedOut) return timeLimit();
    // Stop during a retry leaves the failed reply as the last one.
    if (stopped) return stoppedOutcome();
    if (promptError) return { status: "failed", error: promptError, sessionId, countsAsFailure: true };
    const stopReason = lastAssistant?.stopReason;
    if (stopReason === "aborted") return stoppedOutcome();
    if (stopReason === "error") {
      const message = typeof lastAssistant?.errorMessage === "string" ? lastAssistant.errorMessage : "Model request failed";
      return { status: "failed", error: message, sessionId, countsAsFailure: true };
    }
    return { status: "succeeded", sessionId, countsAsFailure: false };
  } catch (error) {
    if (timedOut) return timeLimit();
    if (stopped) return stoppedOutcome();
    return { status: "failed", error: errorText(error), ...(sessionId ? { sessionId } : {}), countsAsFailure: true };
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
    if (graceTimer) clearTimeout(graceTimer);
    unsubscribe?.();
  }
}
