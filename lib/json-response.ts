const COMPRESSION_THRESHOLD_BYTES = 1024;

export function jsonResponse(
  data: unknown,
  init: ResponseInit = {},
): Response {
  const body = JSON.stringify(data);
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");

  if (Buffer.byteLength(body) >= COMPRESSION_THRESHOLD_BYTES) {
    const vary = headers.get("Vary") ?? "";
    const fields = vary.toLowerCase().split(",").map((field) => field.trim());
    if (!fields.includes("*") && !fields.includes("accept-encoding")) headers.append("Vary", "Accept-Encoding");
  }

  // Next's HTTP server negotiates compression. Its route adapter strips
  // Content-Encoding, so a pre-compressed body reaches clients as invalid JSON.
  return new Response(body, { ...init, headers });
}
