import { rejectWorker } from "@/lib/worker-session-dispatch";
import { isCloudRequest } from "@/lib/cloud-picker";
import { cloudTaskAction, cloudTaskExecuting, cloudTaskForCwd, getCloudTask } from "@/lib/cloud-task";
import { hasJsonContentType } from "@/lib/request-security";
import { getRpcSession, hasBusyRpcSessionForCwd } from "@/lib/rpc-manager";
import { readSessionHeader, resolveSessionPath } from "@/lib/session-reader";

type Context = { params: Promise<{ id: string }> };

// Resolve the binding server-side. An action never accepts a task ID, path,
// runtime, repository or SSH destination supplied by the client.
async function handle(req: Request, { params }: Context) {
  const { id } = await params;
  const denied = rejectWorker(req, id);
  if (denied) return denied;
  if (!isCloudRequest(req)) return new Response(null, { status: 403 });
  const live = getRpcSession(id);
  const file = live?.cwd ? null : await resolveSessionPath(id);
  const cwd = live?.cwd || (file && readSessionHeader(file)?.cwd);
  try {
    const task = cwd && cloudTaskForCwd(cwd);
    if (!task || !cwd) return new Response(null, { status: 404 });
    // The leader and all swarm members share one binding. A finished member
    // must not pause/export the workspace out from under its active siblings.
    const busy = () => cloudTaskExecuting(task) || hasBusyRpcSessionForCwd(cwd);
    let patch: string | undefined, warning = false;
    if (req.method === "POST") {
      if (!hasJsonContentType(req)) return new Response(null, { status: 415 });
      const action: unknown = (await req.json().catch(() => null))?.action;
      if (action !== "resume" && action !== "pause" && action !== "export") return new Response(null, { status: 400 });
      if (busy()) return new Response(null, { status: 409 });
      const result = await cloudTaskAction(task, action) as { patch?: string; checkpoint?: { patch?: string }; warning?: unknown };
      patch = result?.patch ?? result?.checkpoint?.patch;
      warning = Boolean(result?.warning);
    }
    const { repo, base, paused, runtime } = await getCloudTask(task);
    return Response.json({ task, repo, base, paused, runtime, patch, warning, executing: busy() }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return new Response(null, { status: 503 });
  }
}

export { handle as GET, handle as POST };
