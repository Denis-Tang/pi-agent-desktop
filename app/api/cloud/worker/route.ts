import { isCloudRequest } from "@/lib/cloud-picker";
import { readServers } from "@/lib/cloud-servers";
import { hasJsonContentType } from "@/lib/request-security";
import { HostIssue, validWorkerRequest, workerSSH } from "@/lib/worker-ssh";

const reply = (value: unknown, status: number) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(req: Request) {
  if (!isCloudRequest(req)) return reply({ error: "Local access required" }, 403);
  if (!hasJsonContentType(req)) return reply({ error: "Expected JSON" }, 415);
  const limit = 512 * 1024;
  if (Number(req.headers.get("content-length")) > limit) return reply({ error: "Request too large" }, 413);
  const text = await req.text().catch(() => "");
  if (Buffer.byteLength(text) > limit) return reply({ error: "Request too large" }, 413);
  let body;
  try { body = JSON.parse(text); } catch { /* rejected below */ }
  if (!body || typeof body.serverId !== "string" || !validWorkerRequest(body)) return reply({ error: "Invalid worker request" }, 400);
  // Delivery RPCs are internal: never proxy unvalidated manifests or binary frames as JSON.
  if (body.action === "deliveries" || body.action === "deliveryRead") return reply({ error: "Invalid worker request" }, 400);
  try {
    const server = (await readServers()).servers.find(s => s.id === body.serverId && s.enabled);
    if (!server) return reply({ error: "Enable and save the server first" }, 404);
    const result = await workerSSH(server.sshHost, body, req.signal);
    return reply(result, result.error && !result.id ? 409 : 200);
  } catch (error) {
    if (error instanceof HostIssue) return reply({ error: error.message, sshIssue: error.issue }, 502);
    return reply({ error: body.action === "install" ? "Installation failed. Check SSH, Linux, Node >=22.19, npm, Git and flock." : "Worker unavailable or busy. Check the task status before retrying." }, 502);
  }
}
