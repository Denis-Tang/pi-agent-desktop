import { branches, pickerResponse } from "@/lib/cloud-picker";

export function GET(req: Request) {
  return pickerResponse(req, () => branches(new URL(req.url).searchParams, req.signal));
}
