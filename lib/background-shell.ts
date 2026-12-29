import { randomUUID } from "node:crypto";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import {
  formatShellCompletionMessage,
  type ActiveBackgroundShell,
  type BackgroundShellKind,
  type ShellCompletionItem,
} from "./shell-completion.ts";

const MAX_PENDING_TASKS = 8;
const MAX_OUTPUT_BYTES = 4_096;

type ExecOptions = Parameters<BashOperations["exec"]>[2];
type ExecResult = Awaited<ReturnType<BashOperations["exec"]>>;
type Outcome = { result: ExecResult } | { error: unknown };
export type ShellFinished = (task: ActiveBackgroundShell, result?: ShellCompletionItem) => void;
type BackgroundShellOptions = {
  onFinished?: ShellFinished;
  getYieldSignal: () => AbortSignal;
  notify: (message: string, item: ShellCompletionItem) => Promise<void>;
  onActiveChange?: () => void;
};

// Pi finalizes its foreground output on an operations error. The extension
// turns this specific handoff into a non-error tool result, without an exit code.
export class BackgroundShellYield extends Error {}

export class BackgroundShell {
  readonly #tasks = new Set<AbortController>();
  readonly #detached = new Map<string, { task: ActiveBackgroundShell; controller: AbortController; output: () => string }>();
  readonly #options: BackgroundShellOptions;

  constructor(options: BackgroundShellOptions) {
    this.#options = options;
  }

  get active(): boolean {
    return this.#tasks.size > 0;
  }

  get detached(): ActiveBackgroundShell[] {
    return [...this.#detached.values()].map(entry => entry.task);
  }

  output(id: string) {
    return this.#detached.get(id)?.output();
  }

  stop(id: string): boolean {
    const entry = this.#detached.get(id);
    if (!entry || entry.controller.signal.aborted) return false;
    entry.controller.abort();
    return true;
  }

  cancelAll(): void {
    const hadDetached = this.#detached.size > 0;
    for (const { task } of this.#detached.values()) this.#options.onFinished?.(task);
    this.#detached.clear();
    for (const task of this.#tasks) task.abort();
    if (hadDetached) this.#options.onActiveChange?.();
  }

  isYield(error: unknown): error is BackgroundShellYield {
    return error instanceof BackgroundShellYield;
  }

  wrap(shell: BackgroundShellKind, operations: BashOperations): BashOperations {
    return {
      exec: (command, cwd, options) => this.run(shell, operations, command, cwd, options),
    };
  }

  private async run(shell: BackgroundShellKind, operations: BashOperations, command: string, cwd: string, {
    signal, onData, timeout, env,
  }: ExecOptions): Promise<ExecResult> {
    if (signal?.aborted) throw new Error("aborted");
    // Reserve before spawning: once running, a command must be able to yield
    // without being killed or indefinitely blocking when the queue is full.
    if (this.#tasks.size >= MAX_PENDING_TASKS) {
      throw new Error(`Too many shell tasks (${MAX_PENDING_TASKS}); wait for a completion before running another command.`);
    }

    const startedAt = Date.now();
    const yieldSignal = this.#options.getYieldSignal();
    const controller = new AbortController();
    const foreground = Promise.withResolvers<ExecResult>();
    let taskId: string | undefined;
    let tail: Buffer = Buffer.alloc(0);
    let truncated = false;
    let forwardData: ExecOptions["onData"] | undefined = onData;
    const abort = () => controller.abort();
    const cleanupForeground = () => {
      signal?.removeEventListener("abort", abort);
      yieldSignal.removeEventListener("abort", yieldToBackground);
    };
    const yieldToBackground = () => {
      if (controller.signal.aborted || taskId) return;
      taskId = `shell-${randomUUID()}`;
      cleanupForeground();
      forwardData = undefined;
      this.#detached.set(taskId, {
        task: { taskId, shell, command, startedAt }, controller, output: () => tail.toString('utf8'),
      });
      this.#options.onActiveChange?.();
      foreground.reject(new BackgroundShellYield(
        `Background shell task ${taskId} (${shell}) is still running. Its result will be reported automatically. `
        + "You can end this turn while you wait. Do not poll or rerun this command.",
      ));
    };
    this.#tasks.add(controller);
    signal?.addEventListener("abort", abort, { once: true });
    if (yieldSignal.aborted) yieldToBackground();
    else yieldSignal.addEventListener("abort", yieldToBackground, { once: true });

    const complete = async () => {
      let outcome: Outcome;
      try {
        const result = await operations.exec(command, cwd, {
          signal: controller.signal,
          timeout,
          env,
          onData(data) {
            if (taskId && controller.signal.aborted) return;
            truncated ||= tail.length + data.length > MAX_OUTPUT_BYTES;
            const chunk = data.subarray(-MAX_OUTPUT_BYTES);
            const keep = MAX_OUTPUT_BYTES - chunk.length;
            tail = Buffer.concat([tail.subarray(Math.max(0, tail.length - keep)), chunk]);
            forwardData?.(data);
          },
        });
        outcome = { result };
      } catch (error) {
        outcome = { error };
      }

      cleanupForeground();
      forwardData = undefined;
      const item = taskId && !controller.signal.aborted
        ? buildCompletionItem(taskId, shell, command, startedAt, outcome, timeout, tail, truncated) : undefined;
      if (taskId && this.#detached.delete(taskId)) {
        this.#options.onFinished?.({ taskId, shell, command, startedAt }, item);
        this.#options.onActiveChange?.();
      }
      try {
        if (!taskId) {
          if ("result" in outcome) foreground.resolve(outcome.result);
          else foreground.reject(outcome.error);
        } else if (item && !controller.signal.aborted) {
          const message = formatShellCompletionMessage(item);
          await this.#options.notify(message, item);
        }
      } catch {
        // Delivery is attempted once; retrying could duplicate a persisted message.
        console.error(`[pi-web] Failed to deliver background shell completion for ${taskId}.`);
      } finally {
        this.#tasks.delete(controller);
        // Stop clears the visible list immediately, but work stays active until exit.
        if (controller.signal.aborted && !this.active) this.#options.onActiveChange?.();
      }
    };
    void complete();
    return foreground.promise;
  }
}

function buildCompletionItem(
  taskId: string,
  shell: BackgroundShellKind,
  command: string,
  startedAt: number,
  outcome: Outcome,
  timeout: number | undefined,
  tail: Buffer,
  truncated: boolean,
): ShellCompletionItem {
  const output = tail.toString("utf8");
  const durationMs = Math.max(0, Date.now() - startedAt);
  if ("result" in outcome) {
    const { exitCode } = outcome.result;
    return {
      taskId,
      shell,
      command,
      status: exitCode === 0 ? "completed" : "failed",
      exitCode,
      durationMs,
      output,
      truncated,
    };
  }
  if (outcome.error instanceof Error && outcome.error.message.startsWith("timeout:") && timeout !== undefined) {
    return {
      taskId,
      shell,
      command,
      status: "timed_out",
      timeout,
      durationMs,
      output,
      truncated,
    };
  }
  const error = outcome.error instanceof Error ? outcome.error.message.slice(0, 1024) : undefined;
  return {
    taskId,
    shell,
    command,
    status: "failed",
    durationMs,
    output,
    truncated,
    ...(error ? { error } : {}),
  };
}
