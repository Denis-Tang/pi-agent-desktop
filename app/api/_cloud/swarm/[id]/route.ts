import { isCloudRequest } from "@/lib/cloud-picker";
import { cloudSwarmSnapshot } from "@/lib/cloud-swarm";

// Reading the board must not start a session or keep an idle wrapper alive.
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isCloudRequest(req)) return new Response(null, { status: 403 });
  const { id } = await params;
  const board = cloudSwarmSnapshot(id);
  const headers = { "Cache-Control": "no-store" };
  if (!board) return new Response(null, { status: 204, headers });
  return Response.json({
    active: board.active,
    members: board.members.map(({ name, sessionId, status, task }) => ({ name, sessionId, status, task })),
    posts: board.posts.map(({ from, text }) => ({ from, text })),
  }, { headers });
}
