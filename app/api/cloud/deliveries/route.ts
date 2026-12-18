import { deliveryDir, isUuid, relativeDeliveryPath } from "@/lib/cloud-delivery";
import { downloadItem, enabledServer, readDeliveries, syncDeliveries } from "@/lib/cloud-delivery-sync";
import { isCloudRequest } from "@/lib/cloud-picker";
import { launchFileManager } from "@/lib/open-in-file-manager";
import { hasJsonContentType } from "@/lib/request-security";

const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const invalid = () => reply({ error: "Invalid delivery request" }, 400);
const missing = () => reply({ error: "Not found" }, 404);

export async function GET(req: Request) {
  if (!isCloudRequest(req)) return reply({ error: "Local access required" }, 403);
  const params = new URL(req.url).searchParams;
  const serverId = params.get("serverId"), taskId = params.get("taskId");
  if (!isUuid(serverId) || !isUuid(taskId)) return invalid();
  try {
    if (!await enabledServer(serverId)) return missing();
    return reply(await readDeliveries(serverId, taskId));
  } catch {
    return reply({ error: "Deliveries unavailable" }, 503);
  }
}

export async function POST(req: Request) {
  if (!isCloudRequest(req)) return reply({ error: "Local access required" }, 403);
  if (!hasJsonContentType(req)) return reply({ error: "Expected JSON" }, 415);
  const { action, serverId, taskId, deliveryId, path } = await req.json().catch(() => null) ?? {};
  if (!isUuid(serverId) || !isUuid(taskId) || !["sync", "download", "reveal"].includes(action)
    || (deliveryId !== undefined && !isUuid(deliveryId)) || (path !== undefined && !relativeDeliveryPath(path))) return invalid();
  try {
    if (!await enabledServer(serverId)) return missing();
    if (action === "sync") {
      // The request can close immediately. The session registry owns the work.
      void syncDeliveries(serverId, taskId).catch(() => {});
      return reply({ ok: true }, 202);
    }
    if (!isUuid(deliveryId) || (action === "download" && !relativeDeliveryPath(path))) return invalid();
    const { deliveries } = await readDeliveries(serverId, taskId);
    const view = deliveries.find(d => d.manifest.id === deliveryId);
    if (!view) return missing();
    if (action === "reveal") {
      await launchFileManager(deliveryDir(serverId, taskId, deliveryId));
      return reply({ ok: true });
    }
    const item = view.manifest.items.find(i => i.path === path);
    if (!item) return missing();
    if (item.auto || !["manual", "failed"].includes(view.items[path].state)) return invalid();
    void downloadItem(serverId, taskId, deliveryId, path).catch(() => {});
    return reply({ ok: true }, 202);
  } catch {
    return reply({ error: "Delivery operation failed" }, 503);
  }
}
