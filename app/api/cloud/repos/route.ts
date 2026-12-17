import { pickerResponse, repositories } from "@/lib/cloud-picker";

export function GET(req: Request) {
  return pickerResponse(req, () => repositories(new URL(req.url).searchParams, req.signal));
}
