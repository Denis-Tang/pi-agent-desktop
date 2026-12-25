import { isCloudRequest } from "@/lib/cloud-picker";
import { readServers } from "@/lib/cloud-servers";
import { hasJsonContentType } from "@/lib/request-security";
import { HostIssue, isProjectAction, ServerEndpointChanged, validWorkerRequest, WorkerStreamingPreflightError, workerSSH } from "@/lib/worker-ssh";
import { MIN_PROJECT_WORKER_VERSION, MIN_PUBLISH_WORKER_VERSION, MIN_WORKSPACE_WORKER_VERSION,
  supportsWorkerWorkspaces, validWorkerWorkspaceStart } from "@/lib/worker-projects";
import { compareVersions, MAX_SEND_IMAGES_TOTAL_BYTES, validSendImages } from "@/lib/worker-chat";

const reply = (value: unknown, status: number) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(req: Request) {
  if (!isCloudRequest(req)) return reply({ error: "Local access required" }, 403);
  if (!hasJsonContentType(req)) return reply({ error: "Expected JSON" }, 415);
  // Also covers a full 16 KiB projectSet script with JSON escaping.
  const limit = 512 * 1024;
  const max = Math.ceil(MAX_SEND_IMAGES_TOTAL_BYTES / 3) * 4 + 1024 * 1024;
  const declared = Number(req.headers.get("content-length"));
  const tooLarge = () => reply({ error: "Request too large" }, 413);
  if (declared > max) return tooLarge();
  let body, size = 0;
  try {
    const reader = req.body?.getReader();
    const chunks: Uint8Array[] = [];
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        void reader.cancel().catch(() => {});
        return tooLarge();
      }
      chunks.push(value);
    }
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch { /* rejected below */ }
  const send = body?.action === "start" || body?.action === "send";
  if (Math.max(size, declared || 0) > limit && !(send && Array.isArray(body.images) && body.images.length)) return tooLarge();
  if (!body || typeof body.serverId !== "string" || !validWorkerRequest(body)
    || (send && !validSendImages(body.images))
    || (body.action === "start" && !validWorkerWorkspaceStart(body))
    || ["deliveries", "deliveryRead", "history", "follow"].includes(body.action)) {
    return reply({ error: "Invalid worker request" }, 400);
  }
  try {
    const server = (await readServers()).servers.find(s => s.id === body.serverId && s.enabled);
    if (!server) return reply({ error: "Enable and save the server first" }, 404);
    const project = isProjectAction(body.action);
    const specialStart = body.action === "start" && ("workspaceKind" in body || ("manualBranch" in body && body.manualBranch === true));
    const defaultBase = body.action === "start" && (body.base === "" || body.base === undefined);
    if (specialStart || project || defaultBase) {
      const minimum = specialStart ? MIN_WORKSPACE_WORKER_VERSION : defaultBase ? MIN_PUBLISH_WORKER_VERSION : MIN_PROJECT_WORKER_VERSION;
      const { version } = await workerSSH(server, { action: "probe", versionOnly: true, serverId: server.id }, req.signal);
      const supported = specialStart ? supportsWorkerWorkspaces(version)
        : typeof version === "string" && compareVersions(version, minimum) >= 0;
      if (!supported) {
        return reply({ code: "worker_outdated", error: "Update Worker to " + minimum }, 409);
      }
    }
    const result = await workerSSH(server, body, req.signal);
    if (project && "error" in result) return reply({ error: "Worker project operation failed." }, 409);
    return reply(result, result.error && !result.id ? 409 : 200);
  } catch (error) {
    if (error instanceof ServerEndpointChanged) return reply({ error: error.message, code: "server_endpoint_changed" }, 409);
    const preflight = error instanceof WorkerStreamingPreflightError;
    const cause = preflight ? error.cause : error;
    if (cause instanceof HostIssue) return reply({ error: cause.message, sshIssue: cause.issue, ...(preflight ? { accepted: false } : {}) }, 502);
    if (preflight) return reply({ error: error.message, accepted: false }, 502);
    return reply({ error: body.action === "install" ? "Installation failed. Check SSH, Linux, Node >=22.19, npm, Git and flock." : "Worker unavailable or busy. Check the task status before retrying." }, 502);
  }
}
