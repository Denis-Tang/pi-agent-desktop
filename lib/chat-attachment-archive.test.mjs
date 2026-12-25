import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { POST } = await jiti.import("../app/api/chat-attachments/archive/route.ts");
const LIMIT = 25 * 1024 * 1024;
const LOCAL_HEADER = Uint8Array.of(0x50, 0x4b, 0x03, 0x04);
const EMPTY_ZIP = Buffer.alloc(22);
EMPTY_ZIP.writeUInt32LE(0x06054b50);
const PDF = Buffer.from("%PDF-1.7\nMock document\n%%EOF\n");
const DOCUMENT_HEADERS = { "content-type": "application/octet-stream", "x-pi-file-extension": "pdf" };

async function fixture(t) {
  const temp = await mkdtemp(join(tmpdir(), "pi-chat-archive-test-"));
  const settings = { TEMP: temp, TMP: temp, TMPDIR: temp, PI_CODING_AGENT_DIR: temp, PI_WEB_HOSTNAME: "127.0.0.1" };
  const previous = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
  Object.assign(process.env, settings);
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(temp, { recursive: true, force: true });
  });
  return temp;
}

function upload(body, headers = {}, signal) {
  return new Request("http://127.0.0.1:30141/api/chat-attachments/archive?filename=ignored.zip", {
    method: "POST",
    duplex: "half",
    headers: { host: "127.0.0.1:30141", "content-type": "application/zip", ...headers },
    body,
    signal,
  });
}

async function assertError(response, status) {
  assert.equal(response.status, status);
  const result = await response.json();
  assert.deepEqual(Object.keys(result), ["error"]);
  assert.equal(typeof result.error, "string");
}

function splitChunks(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

test("stages only the unchanged ZIP bytes in a new private temp directory", async (t) => {
  const temp = await fixture(t);
  const paths = [];
  for (let i = 0; i < 2; i++) {
    const body = splitChunks([EMPTY_ZIP.subarray(0, 1), EMPTY_ZIP.subarray(1, 3), EMPTY_ZIP.subarray(3)]);
    const response = await POST(upload(body, { "content-disposition": 'attachment; filename="ignored.zip"' }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { path } = await response.json();
    assert.ok(isAbsolute(path));
    assert.equal(dirname(dirname(path)), temp);
    assert.equal(basename(path), "attachment.zip");
    assert.deepEqual(await readdir(dirname(path)), ["attachment.zip"]);
    assert.deepEqual(await readFile(path), EMPTY_ZIP);
    if (process.platform !== "win32") {
      assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
    }
    paths.push(path);
  }
  assert.notEqual(dirname(paths[0]), dirname(paths[1]));
});

test("stages unmodified documents under an isolated fixed filename", async (t) => {
  const temp = await fixture(t);
  const directories = new Set();
  for (const [extension, bytes] of [["pdf", PDF], ["xlsx", LOCAL_HEADER], ["txt", Buffer.from("hi")]]) {
    const body = splitChunks([bytes.subarray(0, 1), bytes.subarray(1)]);
    const response = await POST(upload(body, {
      ...DOCUMENT_HEADERS,
      "x-pi-file-extension": extension,
      "content-disposition": 'attachment; filename="ignored.exe"',
    }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { path } = await response.json();
    const directory = dirname(path);
    assert.ok(isAbsolute(path));
    assert.equal(dirname(directory), temp);
    assert.equal(basename(path), `attachment.${extension}`);
    assert.deepEqual(await readdir(directory), [`attachment.${extension}`]);
    assert.deepEqual(await readFile(path), Buffer.from(bytes));
    if (process.platform !== "win32") {
      assert.equal((await stat(directory)).mode & 0o777, 0o700);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
    }
    directories.add(directory);
  }
  assert.equal(directories.size, 3);
});

test("defaults untrusted or missing document extensions to bin", async (t) => {
  await fixture(t);
  for (const extension of [undefined, "exe", "ps1", "docm", "zip", ".pdf", "PDF", "../pdf", "dir\\pdf", "pdf,txt"]) {
    const response = await POST(upload(PDF, {
      "content-type": "application/octet-stream",
      ...(extension !== undefined ? { "x-pi-file-extension": extension } : {}),
    }));
    assert.equal(response.status, 200);
    const { path } = await response.json();
    assert.equal(basename(path), "attachment.bin");
    assert.deepEqual(await readFile(path), PDF);
  }
});

test("ignores the extension header on ZIP requests without bypassing signature validation", async (t) => {
  const temp = await fixture(t);
  const headers = { "x-pi-file-extension": "pdf" };
  await assertError(await POST(upload(PDF, headers)), 400);
  assert.deepEqual(await readdir(temp), []);
  const response = await POST(upload(EMPTY_ZIP, headers));
  assert.equal(response.status, 200);
  assert.equal(basename((await response.json()).path), "attachment.zip");
});

test("rejects remote, relayed and cross-origin requests without reading or staging them", async (t) => {
  const temp = await fixture(t);
  for (const headers of [
    { host: "phone.example" },
    { "x-forwarded-for": "127.0.0.1, 192.0.2.2" },
    { origin: "https://other.example" },
  ]) {
    for (const [body, mediaHeaders] of [[EMPTY_ZIP, {}], [PDF, DOCUMENT_HEADERS]]) {
      const request = upload(body, { ...mediaHeaders, ...headers });
      await assertError(await POST(request), 403);
      assert.equal(request.bodyUsed, false);
    }
  }
  assert.deepEqual(await readdir(temp), []);
});

test("rejects a wrong media type, missing body and invalid ZIP signatures", async (t) => {
  const temp = await fixture(t);
  await assertError(await POST(upload(EMPTY_ZIP, { "content-type": "application/pdf" })), 415);
  for (const body of [null, new Uint8Array(), LOCAL_HEADER.slice(0, 3), Uint8Array.of(1, 2, 3, 4)]) {
    await assertError(await POST(upload(body)), 400);
  }
  for (const body of [null, new Uint8Array()]) {
    await assertError(await POST(upload(body, DOCUMENT_HEADERS)), 400);
  }
  assert.deepEqual(await readdir(temp), []);
});

test("rejects an oversized declared length without reading the body", async (t) => {
  const temp = await fixture(t);
  for (const [body, mediaHeaders] of [[EMPTY_ZIP, {}], [PDF, DOCUMENT_HEADERS]]) {
    const request = upload(body, { ...mediaHeaders, "content-length": String(LIMIT + 1) });
    await assertError(await POST(request), 413);
    assert.equal(request.bodyUsed, false);
  }
  assert.deepEqual(await readdir(temp), []);
});

test("stages exactly 25 MiB without requiring a Content-Length", async (t) => {
  const temp = await fixture(t);
  const chunk = Buffer.alloc(1024 * 1024);
  chunk.set(LOCAL_HEADER);
  const response = await POST(upload(splitChunks(Array(25).fill(chunk))));
  assert.equal(response.status, 200);
  const { path } = await response.json();
  assert.equal((await stat(path)).size, LIMIT);
  assert.equal((await readdir(temp)).length, 1);
});

test("cancels a streamed overflow and removes staged bytes even with a false Content-Length", async (t) => {
  const temp = await fixture(t);
  for (const [firstBytes, mediaHeaders] of [[LOCAL_HEADER, {}], [PDF, DOCUMENT_HEADERS]]) {
    const chunk = Buffer.alloc(1024 * 1024);
    chunk.set(firstBytes);
    let remaining = 25;
    let cancelled = false;
    const body = new ReadableStream({
      pull(controller) {
        controller.enqueue(remaining-- > 0 ? chunk : Uint8Array.of(0));
      },
      cancel() { cancelled = true; },
    });
    await assertError(await POST(upload(body, { ...mediaHeaders, "content-length": "4" })), 413);
    assert.equal(cancelled, true);
    assert.deepEqual(await readdir(temp), []);
  }
});

test("removes partial staging when the request is aborted", async (t) => {
  const temp = await fixture(t);
  for (const [firstBytes, mediaHeaders] of [[LOCAL_HEADER, {}], [PDF, DOCUMENT_HEADERS]]) {
    const abort = new AbortController();
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) { controller.enqueue(firstBytes); },
      pull() { abort.abort(); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    await assertError(await POST(upload(body, mediaHeaders, abort.signal)), 400);
    assert.equal(cancelled, true);
    assert.deepEqual(await readdir(temp), []);
  }
});
