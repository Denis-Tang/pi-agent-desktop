import { isCloudRequest, pickerResponse } from "@/lib/cloud-picker";
import { parseServers, readServers, saveServers } from "@/lib/cloud-servers";
import { hasJsonContentType } from "@/lib/request-security";
import { listUsbDevices, supportsUsb } from "@/lib/cloud-usb";
import { invalidateWorkerServerCache } from "@/lib/worker-session-registry";

export function GET(req: Request) {
  if (new URL(req.url).searchParams.get("usb") === "devices") {
    return pickerResponse(req, async () => supportsUsb()
      ? { supported: true, devices: await listUsbDevices(req.signal) }
      : { supported: false, devices: [] });
  }
  return pickerResponse(req, readServers);
}

const headers = { "Cache-Control": "no-store" };

export async function PUT(req: Request) {
  if (!isCloudRequest(req)) return new Response(null, { status: 403, headers });
  if (!hasJsonContentType(req)) return new Response(null, { status: 415, headers });
  const body = await req.json().catch(() => null);
  const servers = parseServers(body?.servers);
  if (!servers || typeof body?.revision !== "string") return new Response(null, { status: 400, headers });
  try {
    const saved = await saveServers(servers, body.revision);
    if (saved) invalidateWorkerServerCache();
    return saved ? Response.json(saved, { headers }) : new Response(null, { status: 409, headers });
  } catch {
    return new Response(null, { status: 500, headers });
  }
}
