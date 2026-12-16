import { isCloudRequest, pickerResponse } from "@/lib/cloud-picker";
import { parseServers, readServers, saveServers } from "@/lib/cloud-servers";
import { hasJsonContentType } from "@/lib/request-security";

export function GET(req: Request) {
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
    return saved ? Response.json(saved, { headers }) : new Response(null, { status: 409, headers });
  } catch {
    return new Response(null, { status: 500, headers });
  }
}
