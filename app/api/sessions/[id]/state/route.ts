import { readWorker, workerFailure } from "@/lib/worker-session-dispatch";
import { NextResponse } from "next/server";
import { getRpcSession } from "@/lib/rpc-manager";
import type { SessionEntry } from "@/lib/types";
import { getSessionSettings, resolveSessionPath } from "@/lib/session-reader";
import { getComposerQueueVersion, getPendingComposerMessages } from "@/lib/composer-queue";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const worker = await readWorker(_req, id);
  if (worker instanceof Response) return worker;
  try {
    if (worker) {
      const { sm, proxy, offline } = worker;
      const settings = getSessionSettings(sm.getEntries() as unknown as SessionEntry[], sm.getLeafId());
      const state = proxy ? {
        ...settings, ...proxy.runState?.(),
        isStreaming: proxy.isStreaming, streamingMessage: proxy.streamingMessage,
      } : settings;
      return NextResponse.json({ running: !!proxy, offline, state });
    }
    const rpc = getRpcSession(id);
    if (rpc?.isAlive()) {
      const state = await rpc.send({ type: "get_state" });
      return NextResponse.json({ running: true, state });
    }

    if (!await resolveSessionPath(id)) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    const pending = getPendingComposerMessages(id);
    return NextResponse.json({ running: false, ...(pending.length ? { state: { queuedMessages: { pending, pendingVersion: getComposerQueueVersion(id) } } } : {}) });
  } catch (error) {
    if (worker) return workerFailure();
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
