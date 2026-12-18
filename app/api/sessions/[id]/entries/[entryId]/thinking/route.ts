import { readWorker, workerFailure } from "@/lib/worker-session-dispatch";
import { NextResponse } from "next/server";
import { readSessionEntryById } from "@/lib/session-entry-read";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string; entryId: string }> },
) {
  const { id, entryId } = await params;
  const worker = await readWorker(req, id);
  if (worker instanceof Response) return worker;
  const blockIndexParam = new URL(req.url).searchParams.get("blockIndex");
  const blockIndex = blockIndexParam === null ? Number.NaN : Number(blockIndexParam);
  if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) {
    return NextResponse.json({ error: "Valid blockIndex is required" }, { status: 400 });
  }

  try {
    const read = worker ? { entry: worker.sm.getEntry(entryId) } : await readSessionEntryById(id, entryId);
    if (!read) return NextResponse.json({ error: "Session not found" }, { status: 404 });

    const { entry } = read;
    if (!entry || entry.type !== "message" || entry.message.role !== "assistant") {
      return NextResponse.json({ error: "Assistant message not found" }, { status: 404 });
    }

    const block = entry.message.content[blockIndex];
    if (!block || block.type !== "thinking") {
      return NextResponse.json({ error: "Thinking block not found" }, { status: 404 });
    }

    return NextResponse.json({ thinking: block.thinking });
  } catch (error) {
    if (worker) return workerFailure();
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
