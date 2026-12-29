import { NextResponse } from "next/server";
import { activityDetail, getRpcTaskSnapshots, stopActivity } from "@/lib/rpc-manager";

export const dynamic = "force-dynamic";

// GET /api/agent/tasks - what each live session is doing, for the Tasks page:
// running and its current step, dialogs waiting for the user, how the last run ended.
export async function GET(request: Request) {
  const id = new URL(request.url).searchParams.get("activity");
  if (id !== null) {
    const detail = activityDetail(id);
    return NextResponse.json(detail ?? {}, { status: detail ? 200 : 404, headers: { "Cache-Control": "no-store" } });
  }
  return NextResponse.json(
    { tasks: getRpcTaskSnapshots(), now: Date.now() },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return new Response(null, { status: 415 });
  const body = await request.json().catch(() => null);
  if (body?.action !== "stop" || typeof body.id !== "string" || !body.id || body.id.length > 512) {
    return new Response(null, { status: 400 });
  }
  const stopped = await stopActivity(body.id).catch(() => false);
  return new Response(null, { status: stopped ? 204 : 409 });
}
