import { isCloudRequest } from "@/lib/cloud-picker";
import { readServers } from "@/lib/cloud-servers";
import { hasJsonContentType } from "@/lib/request-security";
import { HostIssue, validWorkerRequest, workerSSH } from "@/lib/worker-ssh";
import { MAX_SEND_IMAGES_TOTAL_BYTES, validSendImages } from "@/lib/worker-chat";

const reply = (value: unknown, status: number) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(req: Request) {
  if (!isCloudRequest(req)) return reply({ error: "Local access required" }, 403);
  if (!hasJsonContentType(req)) return reply({ error: "Expected JSON" }, 415);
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
    || ["deliveries", "deliveryRead", "history", "follow"].includes(body.action)) {
    return reply({ error: "Invalid worker request" }, 400);
  }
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
