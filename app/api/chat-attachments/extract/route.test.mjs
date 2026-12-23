import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { POST } = await jiti.import("./route.ts");

function makeFakeZip({ uncompressedSize, entryCount = 1 }) {
  // Minimal ZIP central directory + EOCD declaring an oversized uncompressed payload.
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0); // central dir signature
  cd.writeUInt32LE(uncompressedSize, 24); // uncompressed size
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(0, 16);
  return Buffer.concat([cd, eocd]);
}

test("chat-attachments/extract rejects chunked oversized streams without buffering past limit", async () => {
  let chunksPulled = 0;
  const stream = new ReadableStream({
    pull(controller) {
      chunksPulled += 1;
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
  });
  const req = new Request("http://127.0.0.1:30141/api/chat-attachments/extract", {
    method: "POST",
    headers: { host: "127.0.0.1:30141" },
    body: stream,
    duplex: "half",
  });
  const res = await POST(req);
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error, "too-large");
  assert.ok(chunksPulled <= 12, `stream kept pulling past limit (${chunksPulled} MiB)`);
});

test("chat-attachments/extract rejects DOCX ZIP bombs before mammoth extraction", async () => {
  const bomb = makeFakeZip({ uncompressedSize: 200 * 1024 * 1024 });
  const req = new Request("http://127.0.0.1:30141/api/chat-attachments/extract", {
    method: "POST",
    headers: { host: "127.0.0.1:30141" },
    body: bomb,
  });
  const res = await POST(req);
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error, "too-large");
});

test("chat-attachments/extract returns 422 for non-ZIP content", async () => {
  const req = new Request("http://127.0.0.1:30141/api/chat-attachments/extract", {
    method: "POST",
    headers: { host: "127.0.0.1:30141" },
    body: Buffer.from("plain text, not a docx zip"),
  });
  const res = await POST(req);
  assert.equal(res.status, 422);
  assert.equal((await res.json()).error, "not-text");
});
