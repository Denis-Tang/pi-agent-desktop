import { BackgroundShell } from "./background-shell";
import type { AgentSessionLike } from "./pi-types";

const MAX_DELIVERY_RETRIES = 5;
const RETRY_BASE_MS = 100;

/** Owned by one live wrapper, never shared by session id across a fork or reload. */
export class SessionToolWaits {
  private steer = new AbortController();
  private readonly reports: { message: string; release: () => void }[] = [];
  private wake?: () => void;
  private delivering = false;
  private activeDeliveryToken?: object;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private deliveryFailures = 0;
  private canceledGeneration = 0;
  private readonly onBackgroundTasksChanged?: () => void;

  // A level, not a pulse: another tool in the same batch can start *after* queue_update.
  readonly getYieldSignal = () => this.steer.signal;
  setSteering(pending: boolean) {
    if (pending) this.steer.abort();
    else if (this.steer.signal.aborted) this.steer = new AbortController();
  }

  readonly shell: BackgroundShell;

  constructor(onBackgroundTasksChanged?: () => void) {
    this.onBackgroundTasksChanged = onBackgroundTasksChanged;
    this.shell = new BackgroundShell({
      getYieldSignal: this.getYieldSignal,
      onBackgroundTasksChanged,
      // Keep the shell slot reserved while a busy session has not taken its report.
      notify: (message) => new Promise<void>(release => {
        this.reports.push({ message, release });
        this.scheduleDelivery();
      }),
    });
  }

  get active() {
    return this.shell.active;
  }

  private clearRetryTimer() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private scheduleRetry(error: unknown, onError?: (error: unknown) => void) {
    if (this.deliveryFailures >= MAX_DELIVERY_RETRIES) {
      this.deliveryFailures = 0;
      this.clearRetryTimer();
      for (const report of this.reports.splice(0)) report.release();
      queueMicrotask(() => this.onBackgroundTasksChanged?.());
      onError?.(error);
      return;
    }
    const delayMs = RETRY_BASE_MS * (2 ** this.deliveryFailures);
    this.deliveryFailures += 1;
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.wake?.();
    }, delayMs);
  }

  bind(
    inner: AgentSessionLike,
    canDeliver: () => boolean,
    beforeDelivery?: () => void,
    onError?: (error: unknown) => void,
  ) {
    this.wake = () => {
      if (this.delivering || !this.reports.length || !canDeliver()) return;
      const generation = this.canceledGeneration;
      this.clearRetryTimer();
      try {
        beforeDelivery?.();
      } catch (error) {
        // Never write on top of a newer transcript that failed to load; retry with bounded backoff.
        console.error("[pi-web] Could not refresh session before shell completion");
        this.scheduleRetry(error, onError);
        return;
      }
      // Claim the batch before starting the turn. sendCustomMessage resolves after the
      // entire run; holding the completion flag that long would suppress its final push.
      const batch = this.reports.splice(0);
      const content = batch.map(report => report.message).join("\n\n");
      let released = false;
      const releaseBatch = () => {
        if (released) return;
        released = true;
        for (const report of batch) report.release();
      };
      const token = {};
      this.delivering = true;
      this.activeDeliveryToken = token;
      let delivery: Promise<void>;
      try {
        delivery = inner.sendCustomMessage({
          customType: "pi-web:shell-completion", display: true,
          content: `Background tool results, not a user request. Apply the latest user instructions; check for changes before relying on earlier results.\n${content}`,
        }, { deliverAs: "followUp", triggerTurn: true });
      } catch (error) {
        if (this.activeDeliveryToken === token) this.delivering = false;
        if (generation === this.canceledGeneration) {
          this.reports.unshift(...batch);
          this.scheduleRetry(error, onError);
        } else {
          releaseBatch();
        }
        return;
      }
      // pi starts the turn before its first await, flipping canDeliver() to false.
      // Release once the run owns the batch; if sendCustomMessage rejects before
      // starting a turn (e.g., compaction in progress), put the batch back to retry.
      if (!canDeliver()) {
        this.deliveryFailures = 0;
        releaseBatch();
      }
      void Promise.resolve(delivery).then(() => {
        if (this.activeDeliveryToken === token) this.delivering = false;
        this.deliveryFailures = 0;
        releaseBatch();
        if (this.reports.length) this.scheduleDelivery();
      }, (error) => {
        if (this.activeDeliveryToken === token) this.delivering = false;
        console.error("[pi-web] Background shell report turn failed");
        if (released || generation !== this.canceledGeneration) {
          releaseBatch();
          if (released) onError?.(error);
          return;
        }
        this.reports.unshift(...batch);
        this.scheduleRetry(error, onError);
      });
    };
  }

  scheduleDelivery() {
    // Let SDK settlement and in-flight user admissions go first. If still
    // busy, the wrapper calls us again at idle. No timer loop or model polling.
    if (this.reports.length) setImmediate(() => this.wake?.());
  }

  cancel() {
    this.canceledGeneration += 1;
    this.delivering = false;
    this.activeDeliveryToken = undefined;
    this.deliveryFailures = 0;
    this.clearRetryTimer();
    const hadReports = this.reports.length > 0;
    for (const report of this.reports.splice(0)) report.release();
    this.shell.cancelAll();
    this.setSteering(false);
    if (hadReports) queueMicrotask(() => this.onBackgroundTasksChanged?.());
  }
}
