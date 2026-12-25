import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const MAX_CHAT_ARCHIVE_BYTES = 25 * 1024 * 1024;

const DOCUMENT_EXTENSIONS = new Set([
  "pdf", "xls", "xlsx", "ppt", "pptx", "csv", "tsv", "doc", "docx", "odt", "ods", "odp", "rtf",
  "txt", "md", "markdown", "json", "html", "htm", "xml", "yaml", "yml",
]);

export class ChatArchiveUploadError extends Error {
  readonly status: 400 | 413 | 415;

  constructor(status: 400 | 413 | 415, message: string) {
    super(message);
    this.status = status;
  }
}

function tooLarge() {
  return new ChatArchiveUploadError(413, "Attachment exceeds 25 MiB");
}

function invalidZip() {
  return new ChatArchiveUploadError(400, "Expected a ZIP attachment");
}

function missingAttachment() {
  return new ChatArchiveUploadError(400, "Expected a non-empty attachment");
}

/** Stage the original bytes in the OS temp area. Its normal cleanup may remove the attachment. */
export async function stageChatAttachmentArchive(request: Request): Promise<string> {
  const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const isZip = type === "application/zip";
  if (!isZip && type !== "application/octet-stream") {
    throw new ChatArchiveUploadError(415, "Content-Type must be application/zip or application/octet-stream");
  }
  const length = request.headers.get("content-length");
  if (length && /^\d+$/.test(length) && Number(length) > MAX_CHAT_ARCHIVE_BYTES) throw tooLarge();
  if (!request.body) throw (isZip ? invalidZip() : missingAttachment());
  request.signal.throwIfAborted();

  const hint = request.headers.get("x-pi-file-extension") ?? "";
  const extension = isZip ? "zip" : DOCUMENT_EXTENSIONS.has(hint) ? hint : "bin";

  const temp = tmpdir();
  if (!isAbsolute(temp)) throw new Error("OS temporary directory must be absolute");
  // mkdtemp creates a 0700 directory on POSIX; Windows inherits the temp directory's ACL.
  const directory = await mkdtemp(join(resolve(temp), "pi-chat-archive-"));
  const path = join(directory, `attachment.${extension}`);
  try {
    const file = await open(path, "wx", 0o600);
    try {
      const signature = isZip ? Buffer.alloc(4) : null;
      let size = 0;
      await request.body.pipeTo(new WritableStream<Uint8Array>({
        async write(chunk) {
          const nextSize = size + chunk.byteLength;
          if (nextSize > MAX_CHAT_ARCHIVE_BYTES) throw tooLarge();
          if (signature && size < signature.length) {
            signature.set(chunk.subarray(0, signature.length - size), size);
            if (nextSize >= signature.length) {
              const magic = signature.readUInt32LE();
              // Local file header or end-of-central-directory for an empty ZIP.
              if (magic !== 0x04034b50 && magic !== 0x06054b50) throw invalidZip();
            }
          }
          await file.writeFile(chunk);
          size = nextSize;
        },
        close() {
          if (signature && size < signature.length) throw invalidZip();
          if (size === 0) throw missingAttachment();
        },
      }), { signal: request.signal });
    } finally {
      await file.close();
    }
    return path;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
