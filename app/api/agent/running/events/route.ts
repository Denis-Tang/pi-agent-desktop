import {
  getBackgroundTasks,
  getBackgroundWorkSessionIds,
  getCompletionNotificationSuppressedRpcSessionIds,
  getRunningRpcSessionIds,
  subscribeRunningSessions,
} from "@/lib/rpc-manager";
import { getScheduler, subscribeScheduledTaskEvents } from "@/lib/scheduled-tasks";
import { getSessionListVersion } from "@/lib/session-reader";
import { getSessionUiStateRevision } from "@/lib/session-ui-state";

export const dynamic = "force-dynamic";

// GET /api/agent/running/events - SSE stream of the set of currently-running
// session ids. Pushes an update whenever any session starts or stops working,
// so the sidebar never has to poll. Scheduled-task events travel on it too: it is
// the page's one app-wide stream (lib/app-event-stream.ts says why).
export async function GET(req: Request) {
  let dispose = () => {};
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      let closed = false;
      let unsubscribe = () => {};
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe();
        req.signal?.removeEventListener("abort", cleanup);
        try { controller.close(); } catch { /* already closed/cancelled */ }
      };
      dispose = cleanup;
      if (req.signal?.aborted) {
        cleanup();
        return;
      }
      req.signal?.addEventListener("abort", cleanup, { once: true });
      const encode = (data: unknown) => {
        if (closed) return false;
        const text = `data: ${JSON.stringify(data)}\n\n`;
        try {
          controller.enqueue(encoder.encode(text));
          return true;
        } catch {
          cleanup();
          return false;
        }
      };

      // Subscribe BEFORE taking the initial snapshot so no state change can slip
      // through the gap between snapshot and subscription. Every frame carries
      // the session-list version: renames/deletes/creates in other windows bump
      // it, letting connected sidebars refetch without waiting for focus.
      // sessionUiStateRevision lets the sidebar pick up pins/archive changed in
      // another window (one stat while the state file is unchanged).
      const frame = (ids: string[]) => ({
        type: "running",
        runningSessionIds: ids,
        backgroundTasks: getBackgroundTasks(),
        // Separate from running: reports can start a later turn, but the session can accept input now.
        subagentsActiveSessionIds: getBackgroundWorkSessionIds(),
        completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds(),
        sessionListVersion: getSessionListVersion(),
        sessionUiStateRevision: getSessionUiStateRevision(),
      });
      const nextUnsubscribe = subscribeRunningSessions((ids) => {
        encode(frame(ids));
      });
      const unsubscribeScheduled = subscribeScheduledTaskEvents(encode);
      const unsubscribeAll = () => { nextUnsubscribe(); unsubscribeScheduled(); };
      if (closed) unsubscribeAll();
      else unsubscribe = unsubscribeAll;

      // Initial snapshot so the client renders the correct state immediately.
      // (A duplicate frame here is harmless: the client just sets the same set.)
      encode(frame(getRunningRpcSessionIds()));
      encode({ type: "scheduler_owner", owner: getScheduler().isOwner() });

      // Heartbeat to keep the connection alive through proxies/timeouts.
      if (!closed) heartbeat = setInterval(() => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(":\n\n")); }
        catch { cleanup(); }
      }, 30_000);

    },
    cancel() {
      dispose();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
