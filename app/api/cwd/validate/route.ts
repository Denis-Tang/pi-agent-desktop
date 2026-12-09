import { NextResponse } from "next/server";
import { validateCwd } from "@/lib/cwd-validate";

export async function POST(req: Request) {
  try {
    const body = await req.json() as { cwd?: unknown } | null;
    const result = await validateCwd(body?.cwd);
    if (result.error !== undefined) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
