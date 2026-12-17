import { NextResponse } from "next/server";
import { isTelemetryEnabled } from "@/lib/telemetry/settings";
import { homedir } from "os";

export async function GET() {
  return NextResponse.json({ home: homedir(), telemetryEnabled: isTelemetryEnabled() }, { headers: { "Cache-Control": "no-store" } });
}
