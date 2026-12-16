import { isCloudRequest } from "@/lib/cloud-picker";
import { cloudTaskAction, cloudTaskExecuting, cloudTaskForCwd, getCloudTask } from "@/lib/cloud-task";
import { hasJsonContentType } from "@/lib/request-security";
import { getRpcSession } from "@/lib/rpc-manager";
import { readSessionHeader, resolveSessionPath } from "@/lib/session-reader";

type Context = { params: Promise<{ id: string }> };

// Resolve the binding server-side. An action never accepts a task ID, path,
// runtime, repository or SSH destination supplied by the client.
async function handle(req: Request, { params }: Context) {
  if (!isCloudRequest(req)) return new Response(null, { status: 403 });
  const { id } = await params;
  const live = getRpcSession(id);
  const file = live?.cwd ? null : await resolveSessionPath(id);
  const cwd = live?.cwd || (file && readSessionHeader(file)?.cwd);
  try {
    const task = cwd && cloudTaskForCwd(cwd);
    if (!task) return new Response(null, { status: 404 });
    let patch: string | undefined, warning = false;
    if (req.method === "POST") {
      if (!hasJsonContentType(req)) return new Response(null, { status: 415 });
      const action: unknown = (await req.json().catch(() => null))?.action;
      if (action !== "resume" && action !== "pause" && action !== "export") return new Response(null, { status: 400 });
      if (getRpcSession(id)?.isRunning() || cloudTaskExecuting(task)) return new Response(null, { status: 409 });
      const result = await cloudTaskAction(task, action) as { patch?: string; checkpoint?: { patch?: string }; warning?: unknown };
      patch = result?.patch ?? result?.checkpoint?.patch;
      warning = Boolean(result?.warning);
    }
    const { repo, base, paused, runtime } = await getCloudTask(task);
    return Response.json({ task, repo, base, paused, runtime, patch, warning, executing: cloudTaskExecuting(task) }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return new Response(null, { status: 503 });
  }
}

export { handle as GET, handle as POST };
