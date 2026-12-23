import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { fileSymlinkSkip } from "../../../../scripts/test-platform.mjs";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { POST } = await jiti.import("./route.ts");

function req(targetPath) {
  return new Request("http://127.0.0.1:30141/api/chat-downloads/reveal", {
    method: "POST",
    headers: { host: "127.0.0.1:30141", "content-type": "application/json" },
    body: JSON.stringify({ path: targetPath }),
  });
}

test("chat-downloads/reveal rejects symlink escaping Downloads", { skip: fileSymlinkSkip }, async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "pi-web-chat-dl-"));
  const downloads = path.join(base, "Downloads");
  const outside = path.join(base, "outside");
  await mkdir(downloads, { recursive: true });
  await mkdir(outside, { recursive: true });
  const secret = path.join(outside, "secret.txt");
  await writeFile(secret, "secret");
  const escapeLink = path.join(downloads, "escape.txt");
  await symlink(secret, escapeLink);

  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevProfile;
    await rm(base, { recursive: true, force: true });
  });

  const res = await POST(req(escapeLink));
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, "access-denied");
});

test("chat-downloads/reveal does not misclassify filenames starting with two dots as traversal", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "pi-web-chat-dl-dots-"));
  const downloads = path.join(base, "Downloads");
  await mkdir(downloads, { recursive: true });

  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevProfile;
    await rm(base, { recursive: true, force: true });
  });

  // Non-existent file named ..notes.txt inside Downloads must reach 404 (not-found),
  // proving containment allowed it instead of rejecting rel.startsWith("..") with 403.
  const res = await POST(req(path.join(downloads, "..notes.txt")));
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, "not-found");
});
