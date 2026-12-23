import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { Readable } from "node:stream";
import { deliveryType, isUuid, relativeDeliveryPath } from "@/lib/cloud-delivery";
import { deliveryFilePath, enabledServer } from "@/lib/cloud-delivery-sync";
import { getAudioMime, getDocumentMime, getFileExt, getImageMime, getVideoMime } from "@/lib/file-types";
import { isLocalRequest } from "@/lib/remote-access";
import { isApiRequestAllowed, isApiRequestOriginAllowed } from "@/lib/request-security";

// Media elements cannot send x-pi-cloud, so unlike the JSON cloud routes this
// read-only route accepts same-origin loads the way /api/files does. Anything a
// browser marks as coming from another site, and any foreign Origin, is refused.
function isLocalMediaRequest(req: Request) {
  const site = req.headers.get("sec-fetch-site");
  return isLocalRequest(req) && isApiRequestAllowed(req) && isApiRequestOriginAllowed(req)
    && (site === null || site === "same-origin" || site === "none");
}

// Generic file previews allow additional formats. Gate by the P1 list first.
function mime(path: string) {
  switch (deliveryType(path)) {
    case "image": return getImageMime(path);
    case "audio": return getAudioMime(path);
    case "video": return getVideoMime(path);
    case "document": return getDocumentMime(path);
    case "model": return getFileExt(path) === "glb" ? "model/gltf-binary" : "model/gltf+json";
    default: return null;
  }
}

const base = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const deny = (status: number) => new Response(null, { status, headers: base });

export async function GET(req: Request) {
  if (!isLocalMediaRequest(req)) return deny(403);
  const params = new URL(req.url).searchParams;
  const serverId = params.get("serverId"), taskId = params.get("taskId"), id = params.get("deliveryId");
  const path = relativeDeliveryPath(params.get("path"));
  if (!isUuid(serverId) || !isUuid(taskId) || !isUuid(id) || !path) return deny(400);
  try {
    if (!await enabledServer(serverId)) return deny(404);
    const file = await deliveryFilePath(serverId, taskId, id, path);
    if (!file) return deny(404);
    const { size } = await stat(file);
    const type = mime(path);
    const headers = new Headers({ ...base, "Content-Type": type ?? "application/octet-stream", "Accept-Ranges": "bytes" });
    if (!type) headers.set("Content-Disposition", "attachment; filename*=UTF-8''" + encodeURIComponent(basename(path)).replace(/'/g, "%27"));
    if (type === "image/svg+xml") headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");

    // Same single-range semantics as /api/files, including suffixes and clamped ends.
    const range = req.headers.get("range");
    let start = 0, end = size - 1;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      const hasBounds = Boolean(match?.[1] || match?.[2]);
      if (match?.[1]) {
        start = Number(match[1]);
        if (match[2]) end = Number(match[2]);
      } else if (match?.[2]) start = Math.max(size - Number(match[2]), 0);
      if (!match || !hasBounds || !Number.isFinite(start) || !Number.isFinite(end) || end < start || start >= size) {
        headers.set("Content-Range", `bytes */${size}`);
        return new Response(null, { status: 416, headers });
      }
      end = Math.min(end, size - 1);
      headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    }
    headers.set("Content-Length", String(end - start + 1));
    const stream = createReadStream(file, range ? { start, end } : undefined);
    const body = Readable.toWeb(stream, { strategy: { highWaterMark: 1 } }) as ReadableStream<Uint8Array>;
    return new Response(body, { status: range ? 206 : 200, headers });
  } catch {
    return deny(404);
  }
}
