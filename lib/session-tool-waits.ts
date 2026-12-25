import { BackgroundShell } from "./background-shell";
import type { AgentSessionLike } from "./pi-types";

/** Owned by one live wrapper, never shared by session id across a fork or reload. */
export class SessionToolWaits {
  private steer = new AbortController();
  private readonly reports: { message: string; release: () => void }[] = [];
  private wake?: () => void;

  // A level, not a pulse: another tool in the same batch can start *after* queue_update.
  readonly getYieldSignal = () => this.steer.signal;
  setSteering(pending: boolean) {
    if (pending) this.steer.abort();
    else if (this.steer.signal.aborted) this.steer = new AbortController();
  }

  readonly shell: BackgroundShell;

  constructor(onBackgroundTasksChanged?: () => void) {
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

  bind(inner: AgentSessionLike, canDeliver: () => boolean, beforeDelivery?: () => void) {
    this.wake = () => {
      if (!this.reports.length || !canDeliver()) return;
      try {
        beforeDelivery?.();
      } catch {
        // Never write on top of a newer transcript that failed to load.
        console.error("[pi-web] Could not refresh session before shell completion");
        return;
      }
      // Claim the batch before starting the turn. sendCustomMessage resolves after the
      // entire run; holding the completion flag that long would suppress its final push.
      const batch = this.reports.splice(0);
      const content = batch.map(report => report.message).join("\n\n");
      for (const report of batch) report.release();
      void inner.sendCustomMessage({
        customType: "pi-web:shell-completion", display: true,
        content: `Background tool results, not a user request. Apply the latest user instructions; check for changes before relying on earlier results.\n${content}`,
      }, { deliverAs: "followUp", triggerTurn: true }).catch(() => {
        console.error("[pi-web] Background shell report turn failed");
      });
    };
  }

  scheduleDelivery() {
    // Let SDK settlement and in-flight user admissions go first. If still
    // busy, the wrapper calls us again at idle. No timer loop or model polling.
    if (this.reports.length) setImmediate(() => this.wake?.());
  }

  cancel() {
    for (const report of this.reports.splice(0)) report.release();
    this.shell.cancelAll();
    this.setSteering(false);
  }
}
