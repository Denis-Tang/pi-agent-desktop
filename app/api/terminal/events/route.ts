import { pageStreamLabel, registerPageStream } from "@/lib/page-stream-registry";
import { subscribeTerminal, type TerminalEvent } from "@/lib/terminal-manager";
import type { TerminalStreamFrame } from "@/lib/terminal-stream";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const QUEUE_BYTES_PER_TERMINAL = 256 * 1024;
const MAX_TERMINALS = 100;

/** `?t=<id>` or `?t=<id>:<offset>`, one per terminal; the offset resumes after output already received. */
function requestedTerminals(req: Request): Map<string, number | undefined> {
  const terminals = new Map<string, number | undefined>();
  for (const value of new URL(req.url).searchParams.getAll("t")) {
    const [, id, cursor] = /^([^:]+)(?::(\d+))?$/.exec(value) ?? [];
    if (!id) continue;
    const after = cursor === undefined ? undefined : Number(cursor);
    terminals.set(id, Number.isSafeInteger(after) ? after : undefined);
  }
  return terminals;
}

// GET /api/terminal/events - one SSE stream for all of a page's terminals, each frame
// naming its terminal (lib/terminal-stream.ts). It ends when its last terminal does.
export async function GET(req: Request) {
  const terminals = requestedTerminals(req);
  if (terminals.size === 0 || terminals.size > MAX_TERMINALS) {
    return new Response("Expected between 1 and 100 terminals", { status: 400 });
  }

  let closeStream: (closeController: boolean) => void = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      const subscriptions = new Map<string, () => void>();
      // The Debug panel's connected pages: which page holds this stream (`?holder=`).
      const releasePage = registerPageStream(pageStreamLabel("terminal", req));
      const cleanup = (closeController: boolean) => {
        if (closed) return;
        closed = true;
        releasePage();
        if (heartbeat) clearInterval(heartbeat);
        for (const unsubscribe of subscriptions.values()) unsubscribe();
        subscriptions.clear();
        req.signal.removeEventListener("abort", abort);
        if (closeController) {
          try { controller.close(); } catch { /* already closed */ }
        }
      };
      const abort = () => cleanup(true);
      // The replay may alone outgrow the queue, so the queue's limit counts from after it:
      // otherwise the first output of a busy terminal would cut off a page still reading.
      let replayed = 0;
      const behind = () => (controller.desiredSize ?? 0) + replayed <= 0;
      const enqueue = (frame: TerminalStreamFrame, replay = false) => {
        try {
          const bytes = encoder.encode(`data: ${JSON.stringify(frame)}\n\n`);
          if (replay) replayed += bytes.byteLength;
          controller.enqueue(bytes);
        } catch {
          cleanup(false);
        }
      };
      const send = (id: string, event: TerminalEvent) => {
        if (closed) return;
        // A consumer that cannot keep up reconnects and resumes from its offsets.
        if (behind()) {
          cleanup(true);
          return;
        }
        enqueue({ id, ...event });
        if (event.type !== "output") {
          subscriptions.get(id)?.();
          subscriptions.delete(id);
          if (subscriptions.size === 0) cleanup(true);
        }
      };
      closeStream = cleanup;

      controller.enqueue(encoder.encode(":\n\n"));
      const exited: { id: string; exitCode: number }[] = [];
      for (const [id, after] of terminals) {
        const subscription = subscribeTerminal(id, (event) => send(id, event), after);
        if (!subscription) {
          enqueue({ id, type: "missing" });
          continue;
        }
        subscriptions.set(id, subscription.unsubscribe);
        enqueue({ id, ...subscription.output }, true);
        if (subscription.exited) exited.push({ id, exitCode: subscription.exitCode ?? 0 });
      }
      for (const { id, exitCode } of exited) {
        if (closed) break;
        enqueue({ id, type: "exit", exitCode });
        subscriptions.get(id)?.();
        subscriptions.delete(id);
      }
      if (subscriptions.size === 0) cleanup(true);
      if (closed) return;
      req.signal.addEventListener("abort", abort, { once: true });
      if (req.signal.aborted) {
        abort();
        return;
      }
      heartbeat = setInterval(() => {
        try {
          if (behind()) cleanup(true);
          else if (!closed) controller.enqueue(encoder.encode(":\n\n"));
        } catch { cleanup(false); }
      }, 30_000);
    },
    cancel() {
      closeStream(false);
    },
  }, { highWaterMark: QUEUE_BYTES_PER_TERMINAL * terminals.size, size: (chunk) => chunk.byteLength });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
