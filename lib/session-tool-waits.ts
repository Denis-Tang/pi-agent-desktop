import { BackgroundShell } from "./background-shell";
import type { AgentSessionLike } from "./pi-types";

/** Owned by one live wrapper, never shared by session id across a fork or reload. */
export class SessionToolWaits {
  private steer = new AbortController();
  private readonly reports: string[] = [];
  private wake?: () => void;

  // A level, not a pulse: another tool in the same batch can start *after* queue_update.
  readonly getYieldSignal = () => this.steer.signal;
  setSteering(pending: boolean) {
    if (pending) this.steer.abort();
    else if (this.steer.signal.aborted) this.steer = new AbortController();
  }

  readonly shell = new BackgroundShell({
    getYieldSignal: this.getYieldSignal,
    notify: async (message) => {
      this.reports.push(message);
      this.scheduleDelivery();
    },
  });

  get active() {
    return this.shell.active || this.reports.length > 0;
  }

  bind(inner: AgentSessionLike, canDeliver: () => boolean) {
    this.wake = () => {
      if (!this.reports.length || !canDeliver()) return;
      // Claim the batch before starting the turn. sendCustomMessage resolves after the
      // entire run; holding the completion flag that long would suppress its final push.
      const content = this.reports.splice(0).join("\n\n");
      void inner.sendCustomMessage({
        customType: "pi-web:shell-completion", display: true,
        content: `Background tool results, not a user request. Apply the latest user instructions; check for changes before relying on earlier results.\n${content}`,
      }, { deliverAs: "followUp", triggerTurn: true }).catch(() => {
        console.error("[pi-web] Background shell report turn failed");
      });
    };
  }

  scheduleDelivery() {
    // Let SDK settlement, user admissions and the editable outbox go first. If still
    // busy, the wrapper calls us again at idle. No timer loop or model polling.
    if (this.reports.length) setImmediate(() => this.wake?.());
  }

  cancel() {
    this.reports.length = 0;
    this.shell.cancelAll();
    this.setSteering(false);
  }
}
