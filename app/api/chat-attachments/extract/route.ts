import { NextResponse } from "next/server";
import {
  readRequestBytesWithinLimit,
  RequestBodyTooLargeError,
} from "@/lib/bounded-form-data";
import { isApiRequestAllowed } from "@/lib/request-security";
import {
  CHAT_ATTACHMENT_EXTRACT_MAX_BYTES,
  CHAT_ATTACHMENT_MAX_FILE_BYTES,
} from "@/lib/chat-attachments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_DOCX_ZIP_ENTRIES = 2048;
const MAX_DOCX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const EOCD_SIGNATURE = 0x06054b50;
const CD_ENTRY_SIGNATURE = 0x02014b50;

/**
 * Bound total uncompressed bytes declared in a DOCX's ZIP central directory
 * before handing it to mammoth so a tiny crafted ZIP bomb cannot OOM Node.
 */
function inspectDocxZipBounds(buffer: Buffer): "ok" | "not-zip" | "too-large" {
  if (buffer.length < 22) return "not-zip";
  const searchStart = Math.max(0, buffer.length - 65557);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= searchStart; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return "not-zip";
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  // ZIP64 sentinels (0xffff / 0xffffffff) or absurd entry counts are refused.
  if (totalEntries === 0xffff || totalEntries > MAX_DOCX_ZIP_ENTRIES) return "too-large";
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff) return "too-large";
  if (cdOffset + cdSize > eocd) return "not-zip";

  let cursor = cdOffset;
  let totalUncompressed = 0;
  for (let entry = 0; entry < totalEntries; entry += 1) {
    if (cursor + 46 > cdOffset + cdSize) return "not-zip";
    if (buffer.readUInt32LE(cursor) !== CD_ENTRY_SIGNATURE) return "not-zip";
    const uncompressed = buffer.readUInt32LE(cursor + 24);
    if (uncompressed === 0xffffffff) return "too-large";
    totalUncompressed += uncompressed;
    if (totalUncompressed > MAX_DOCX_UNCOMPRESSED_BYTES) return "too-large";
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return "ok";
}

/**
 * Plain text of a Word document attached to a chat. The browser sends the file body as-is;
 * nothing is written to disk and no path is involved, so the chat's "no file access" holds.
 */
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  try {
    const raw = await readRequestBytesWithinLimit(req, CHAT_ATTACHMENT_EXTRACT_MAX_BYTES);
    const buffer = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (buffer.length === 0) {
      return NextResponse.json({ error: "not-text" }, { status: 400 });
    }
    const zipState = inspectDocxZipBounds(buffer);
    if (zipState === "too-large") {
      return NextResponse.json({ error: "too-large" }, { status: 413 });
    }
    if (zipState === "not-zip") {
      return NextResponse.json({ error: "not-text" }, { status: 422 });
    }
    const mammoth = await import("mammoth");
    const { value } = await mammoth.extractRawText({ buffer });
    const text = value.replace(/\r\n?/g, "\n").trim();
    if (!text) return NextResponse.json({ error: "not-text" }, { status: 422 });
    if (Buffer.byteLength(text, "utf8") > CHAT_ATTACHMENT_MAX_FILE_BYTES) {
      return NextResponse.json({ error: "too-large" }, { status: 413 });
    }
    return NextResponse.json({ text });
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: "too-large" }, { status: 413 });
    }
    return NextResponse.json({ error: "not-text" }, { status: 422 });
  }
}
