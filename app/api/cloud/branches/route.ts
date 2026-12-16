import { branches, pickerResponse } from "@/lib/cloud-picker";

export function GET(req: Request) {
  const repo = new URL(req.url).searchParams.get("repo") ?? "";
  return pickerResponse(req, () => branches(repo, req.signal));
}
