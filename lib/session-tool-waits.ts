import { BackgroundShell, type ShellFinished } from "./background-shell";
import type { AgentSessionLike } from "./pi-types";
import {
  SHELL_COMPLETION_CUSTOM_TYPE,
  wrapShellCompletionBatchForModel,
  type ActiveBackgroundShell,
  type ShellCompletionDetails,
  type ShellCompletionItem,
} from "./shell-completion";

export interface SessionToolWaitsBindOptions {
  canDeliver: () => boolean;
  canSteerAtTurnEnd?: (message: unknown) => boolean;
  beforeDelivery?: () => void;
  onActiveChange?: () => void;
  onFinished?: ShellFinished;
}

/** Owned by one live wrapper, never shared by session id across a fork or reload. */
export class SessionToolWaits {
  private steer = new AbortController();
  private readonly reports: { message: string; item: ShellCompletionItem; release: () => void }[] = [];
  private wake?: () => void;
  private steerAtTurnEnd?: (message: unknown) => boolean;
  private activeChangeListener?: () => void;
  private finishedListener?: ShellFinished;

  // A level, not a pulse: another tool in the same batch can start *after* queue_update.
  readonly getYieldSignal = () => this.steer.signal;
  setSteering(pending: boolean) {
    if (pending) this.steer.abort();
    else if (this.steer.signal.aborted) this.steer = new AbortController();
  }

  readonly shell = new BackgroundShell({
    getYieldSignal: this.getYieldSignal,
    // Keep the shell slot reserved while a busy session has not taken its report.
    notify: (message, item) => new Promise<void>(release => {
      this.reports.push({ message, item, release });
      this.scheduleDelivery();
    }),
    onFinished: (task, result) => this.finishedListener?.(task, result),
    onActiveChange: () => {
      this.activeChangeListener?.();
    },
  });

  get active() {
    return this.shell.active;
  }

  get activeBackgroundShells(): ActiveBackgroundShell[] {
    return this.shell.detached;
  }

  bind(
    inner: AgentSessionLike,
    canDeliverOrOptions: (() => boolean) | SessionToolWaitsBindOptions,
    beforeDeliveryArg?: () => void,
  ) {
    const options: SessionToolWaitsBindOptions = typeof canDeliverOrOptions === "function"
      ? { canDeliver: canDeliverOrOptions, beforeDelivery: beforeDeliveryArg }
      : canDeliverOrOptions;
    this.activeChangeListener = options.onActiveChange;
    this.finishedListener = options.onFinished;

    const buildBatchPayload = (batch: readonly { message: string; item: ShellCompletionItem }[]) => {
      const details: ShellCompletionDetails = {
        version: 1,
        tasks: batch.map(report => report.item),
      };
      return {
        customType: SHELL_COMPLETION_CUSTOM_TYPE,
        display: true,
        content: wrapShellCompletionBatchForModel(batch.map(report => report.message)),
        details,
      };
    };

    this.steerAtTurnEnd = (message: unknown) => {
      if (!this.reports.length || !options.canSteerAtTurnEnd?.(message)) return false;
      const batch = this.reports.splice(0);
      for (const report of batch) report.release();
      void inner.sendCustomMessage(buildBatchPayload(batch), { deliverAs: "steer" }).catch(() => {
        console.error("[pi-web] Background shell steer delivery failed");
      });
      return true;
    };

    this.wake = () => {
      if (!this.reports.length || !options.canDeliver()) return;
      try {
        options.beforeDelivery?.();
      } catch {
        // Never write on top of a newer transcript that failed to load.
        console.error("[pi-web] Could not refresh session before shell completion");
        return;
      }
      // Claim the batch before starting the turn. sendCustomMessage resolves after the
      // entire run; holding the completion flag that long would suppress its final push.
      const batch = this.reports.splice(0);
      for (const report of batch) report.release();
      void inner.sendCustomMessage(
        buildBatchPayload(batch),
        { deliverAs: "followUp", triggerTurn: true },
      ).catch(() => {
        console.error("[pi-web] Background shell report turn failed");
      });
    };
  }

  /**
   * Hand completed background shell reports into the running agent at a turn boundary
   * (`turn_end`), so the model consumes them before writing its final response instead
   * of waking the session after it already concluded.
   */
  deliverAtTurnEnd(message: unknown): boolean {
    if (!this.reports.length || !this.steerAtTurnEnd) return false;
    return this.steerAtTurnEnd(message);
  }

  scheduleDelivery() {
    // Let SDK settlement and in-flight user admissions go first. If still
    // busy, deliverAtTurnEnd() picks it up at the next turn boundary or the
    // wrapper calls us again at idle. No timer loop or model polling.
    if (this.reports.length) setImmediate(() => this.wake?.());
  }

  cancel() {
    for (const report of this.reports.splice(0)) report.release();
    this.shell.cancelAll();
    this.setSteering(false);
  }
}
