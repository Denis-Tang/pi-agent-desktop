import { rejectWorker } from "@/lib/worker-session-dispatch";
import { randomUUID } from "node:crypto";
import { isCloudRequest } from "@/lib/cloud-picker";
import { honorControllerIssue } from "@/lib/cloud-servers";
import { cloudTaskAction, cloudTaskCwd, cloudTaskForCwd, createCloudTask, getCloudTask } from "@/lib/cloud-task";
import { checkCloudModel } from "@/lib/cloud-models";
import { startCloudSubmission } from "@/lib/cloud-session-start";
import { hasJsonContentType } from "@/lib/request-security";
import { getAgentDir, invalidateSessionListCache, readSessionHeader, readLatestSessionEntryId, resolveSessionPath } from "@/lib/session-reader";
import { getRpcSession, startRpcSession } from "@/lib/rpc-manager";

export async function POST(req: Request) {
  if (!isCloudRequest(req)) return new Response(null, { status: 403 });
  if (!hasJsonContentType(req)) return new Response(null, { status: 415 });
  const input = await req.json().catch(() => null);
  const denied = rejectWorker(req, input?.sessionId);
  if (denied) return denied;
  let blocked: Response | undefined;
  const result = await startCloudSubmission(input, {
    agentDir: getAgentDir(),
    create: createCloudTask,
    cwdForTask: cloudTaskCwd,
    checkModel: checkCloudModel,
    checkController: honorControllerIssue,
    resume: task => cloudTaskAction(task, "resume"),
    async sessionState(id, task) {
      blocked = rejectWorker(req, id);
      if (blocked) return "busy";
      const live = getRpcSession(id);
      if (live) {
        if (!live.isAlive() || cloudTaskForCwd(live.cwd) !== task) return "busy";
        return live.getPendingPromptPreview() || live.inner.sessionManager.getEntries().some(e => e.type === "message" && e.message.role === "user") ? "available" : "busy";
      }
      const path = await resolveSessionPath(id);
      if (!path) return "missing";
      const header = readSessionHeader(path);
      if (!header || header.id !== id || cloudTaskForCwd(header.cwd) !== task) return "busy";
      return readLatestSessionEntryId(path) ? "available" : "missing";
    },
    async open({ task, cwd }, { serverId, repo, base, provider, modelId, message, images }) {
      const target = await getCloudTask(task);
      if (cloudTaskForCwd(cwd) !== task || target.serverId !== serverId || target.repo !== repo
        || target.base !== base || target.runtime !== "debian" || target.paused) throw new Error("Task unavailable");
      const { session, realSessionId } = await startRpcSession(`__new__${randomUUID()}`, "", cwd, {
        cloudTask: task, initialModel: { provider, modelId },
      });
      if (cloudTaskForCwd(session.cwd) !== task) throw new Error("Unexpected session workspace");
      return {
        sessionId: realSessionId,
        async send() {
          await session.send({ type: "prompt", message, images });
          invalidateSessionListCache();
        },
      };
    },
  });
  if (blocked) return blocked;
  return Response.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } });
}
