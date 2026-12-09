import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("sidebar projects persist across reads and a fresh removal check sees newly created sessions", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-sidebar-route-")));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = path.join(dir, "agent");
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { GET, POST } = await createJiti(import.meta.url, { alias: { "@": process.cwd() } }).import("./route.ts");
  const post = (body) => POST(new Request("http://localhost/api/sidebar-projects", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  const root = path.join(dir, "project");
  const chats = path.join(process.env.PI_CODING_AGENT_DIR, "chats");
  const chatAlias = path.join(dir, "chat-alias");
  fs.mkdirSync(root);
  fs.mkdirSync(chats, { recursive: true });
  fs.symlinkSync(chats, chatAlias, process.platform === "win32" ? "junction" : "dir");
  assert.equal((await post({ action: "add", cwd: chats })).status, 400);
  assert.equal((await post({ action: "add", cwd: chatAlias })).status, 400);
  assert.equal((await post({ action: "add", cwd: path.join(dir, "missing") })).status, 400);
  assert.equal((await post({ action: "reorder", order: [1] })).status, 400);

  const added = await post({ action: "add", cwd: root, createdAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(added.status, 200);
  const { projectRoot, projectKey, state } = await added.json();
  assert.equal(projectRoot, root);
  assert.equal(state.projects[0].root, root);
  assert.notEqual(state.projects[0].createdAt, "2026-01-01T00:00:00.000Z");
  const retained = await post({ action: "retain", projectRoot: root, createdAt: "2026-01-01T00:00:00.000Z" });
  assert.equal((await retained.json()).state.projects[0].createdAt, "2026-01-01T00:00:00.000Z");
  const reordered = await post({ action: "reorder", order: [projectKey] });
  assert.equal(reordered.status, 200);
  assert.deepEqual(await (await GET()).json(), {
    projects: [{ key: projectKey, root, createdAt: "2026-01-01T00:00:00.000Z" }], order: [projectKey],
  });

  const sessionDir = path.join(process.env.PI_CODING_AGENT_DIR, "sessions", "project");
  const sessionPath = path.join(sessionDir, "session.jsonl");
  fs.mkdirSync(sessionDir, { recursive: true });
  const id = crypto.randomUUID();
  const timestamp = "2026-01-02T00:00:00.000Z";
  fs.writeFileSync(sessionPath, [
    { type: "session", version: 3, id, timestamp, cwd: root },
    { type: "message", id: "user001", parentId: null, timestamp, message: { role: "user", content: "hello", timestamp: Date.parse(timestamp) } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const conflict = await post({ action: "remove", projectRoot: root });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: "Project still has sessions", hasSessions: true });

  fs.unlinkSync(sessionPath);
  const removed = await post({ action: "remove", projectRoot: root });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { state: { version: 1, projects: [], order: [] }, removed: true });
  assert.ok(fs.statSync(root).isDirectory());
});
