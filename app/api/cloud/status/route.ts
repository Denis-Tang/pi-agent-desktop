import { pickerResponse } from "@/lib/cloud-picker";
import { probeServer } from "@/lib/cloud-servers";

export function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("server") ?? "";
  return pickerResponse(req, () => probeServer(id, req.signal));
}
