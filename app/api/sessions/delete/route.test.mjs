import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { POST } = await jiti.import("./route.ts");
const { invalidateSessionListCache, invalidateSessionPathCache } = await jiti.import("../../../../lib/session-reader.ts");
const { createSideMetadataEntry } = await jiti.import("../../../../lib/side-session.ts");

const MAIN = "bulk-main";
const SIDE = "bulk-side";
const OTHER = "bulk-other";
// Only a hand-edited file has an id like this; it must not block the others.
const ODD = "review draft";

test("a bulk delete keeps an idle session whose side chat is running, and deletes the rest", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-bulk-delete-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousRegistry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    globalThis.__piSessions = previousRegistry;
    for (const id of [MAIN, SIDE, OTHER]) invalidateSessionPathCache(id);
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });

  const folder = join(dir, "sessions", "project");
  await mkdir(folder, { recursive: true });
  const timestamp = "2026-10-01T00:00:00.000Z";
  const paths = {};
  for (const id of [MAIN, SIDE, OTHER]) {
    paths[id] = join(folder, `2026-10-01T00-00-00-000Z_${id}.jsonl`);
    const entries = [
      { type: "session", version: 3, id, timestamp, cwd: dir },
      ...(id === SIDE ? [createSideMetadataEntry(MAIN, "meta", null)] : []),
      { type: "message", id: "u1", parentId: id === SIDE ? "meta" : null, timestamp, message: { role: "user", content: `hello ${id}` } },
    ];
    await writeFile(paths[id], `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  }
  let stopped = false;
  globalThis.__piSessions = new Map([[SIDE, {
    sessionId: SIDE,
    sessionFile: paths[SIDE],
    isAlive: () => true,
    isRunning: () => true,
    isAwaitingInput: () => false,
    shutdown: async () => { stopped = true; },
  }]]);

  const remove = async () => {
    const response = await POST(new Request("http://localhost/api/sessions/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "localhost" },
      body: JSON.stringify({ ids: [MAIN, OTHER, ODD] }),
    }));
    assert.equal(response.status, 200, response.status === 200 ? "" : await response.clone().text());
    return response.json();
  };
  assert.deepEqual(await remove(), { deleted: [OTHER], missing: [ODD], running: [MAIN] });
  assert.equal(stopped, false, "the running side chat is not stopped");
  assert.ok(existsSync(paths[MAIN]));
  assert.ok(existsSync(paths[SIDE]));
  assert.equal(existsSync(paths[OTHER]), false);

  // Once it is idle, the side chat goes with its parent.
  globalThis.__piSessions = new Map();
  const result = await remove();
  assert.deepEqual(result.deleted.sort(), [MAIN, SIDE].sort());
  assert.equal(existsSync(paths[SIDE]), false);
});
