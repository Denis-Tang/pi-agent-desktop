import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { linkDirectory } from "../scripts/test-platform.mjs";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { cloudCwdIdentity, isCloudCwd } = await jiti.import("./cloud-cwd.ts");
const task = "0123456789abcdef";

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "pi-web-cloud-cwd-"));
  const dir = await realpath(base);
  const agentDir = join(dir, "agent");
  const previous = { agent: process.env.PI_CODING_AGENT_DIR, home: process.env.PI_AGENT_HOME };
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_AGENT_HOME = dir;
  t.after(async () => {
    if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.agent;
    if (previous.home === undefined) delete process.env.PI_AGENT_HOME;
    else process.env.PI_AGENT_HOME = previous.home;
    await rm(base, { recursive: true, force: true });
  });
  const cloud = join(agentDir, "cloud-workspaces", task);
  const local = join(dir, "other-app", "cloud-workspaces", task);
  const alias = join(dir, "alias");
  await mkdir(cloud, { recursive: true });
  await mkdir(local, { recursive: true });
  await linkDirectory(cloud, alias);
  return { dir, agentDir, cloud, local, alias };
}

test("cwd identity recognizes aliases, removed placeholders and invalid or conflicting reservations", async (t) => {
  const { dir, agentDir, cloud, local, alias } = await fixture(t);
  assert.deepEqual(cloudCwdIdentity(cloud), { task, cwd: cloud });
  assert.deepEqual(cloudCwdIdentity(alias), { task, cwd: cloud });
  assert.equal(cloudCwdIdentity(local), undefined, "another app's folder with the same suffix is local");
  const removed = join(dirname(cloud), "ffffffffffffffff");
  assert.deepEqual(cloudCwdIdentity(removed), { task: "ffffffffffffffff", cwd: removed });
  const conflicting = join(dirname(cloud), "aaaaaaaaaaaaaaaa");
  await linkDirectory(cloud, conflicting);
  assert.throws(() => cloudCwdIdentity(conflicting), /conflicting bindings/);
  assert.equal(isCloudCwd(conflicting), true);
  const outgoing = join(dirname(cloud), "bbbbbbbbbbbbbbbb");
  await linkDirectory(local, outgoing);
  assert.deepEqual(cloudCwdIdentity(outgoing), { task: "bbbbbbbbbbbbbbbb", cwd: outgoing });
  assert.equal(isCloudCwd(`${cloud}${sep}..${sep}..`), true);

  const linkedAgent = join(dir, "linked-agent");
  await linkDirectory(agentDir, linkedAgent);
  process.env.PI_CODING_AGENT_DIR = linkedAgent;
  assert.deepEqual(cloudCwdIdentity(alias), { task, cwd: cloud }, "the profile directory can itself be linked");
  assert.equal(isCloudCwd(local), false);

  if (process.platform !== "win32") {
    const child = join(cloud, "nested");
    const link = join(dir, "child-link");
    await mkdir(child);
    await linkDirectory(child, link);
    assert.equal(isCloudCwd(`${link}/..`), true, "the filesystem follows a link before climbing to its parent");
    assert.equal(isCloudCwd(`${local}/..`), false);
  }
});

function post(route, body, headers = {}) {
  return new Request(`http://localhost/api/${route}`, {
    method: "POST", headers: { host: "localhost", "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });
}

async function writeSession(agentDir, cwd, file) {
  const id = randomUUID();
  const filePath = join(agentDir, "sessions", "fixture", `2026-01-01T00-00-00.000Z_${id}.jsonl`);
  const timestamp = "2026-01-01T00:00:00.000Z";
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, [
    { type: "session", id, cwd, timestamp, version: 3 },
    { type: "message", id: "12345678", parentId: null, timestamp, message: { role: "user", content: `Read ${file}`, timestamp: 1 } },
    { type: "message", id: "9abcdef0", parentId: "12345678", timestamp, message: { role: "bashExecution", command: "fixture", output: "", exitCode: 0, cancelled: false, truncated: false, fullOutputPath: file, timestamp: 2 } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  return id;
}

test("local cwd routes and transcript grants refuse the same aliases without changing the allow-list", async (t) => {
  const { dir, agentDir, cloud, local, alias } = await fixture(t);
  const { POST: validate } = await jiti.import("../app/api/cwd/validate/route.ts");
  const { GET: index } = await jiti.import("../app/api/file-index/route.ts");
  const { POST: terminal } = await jiti.import("../app/api/terminal/route.ts");
  const { POST: agentNew } = await jiti.import("../app/api/agent/new/route.ts");
  const { POST: agentCommand } = await jiti.import("../app/api/agent/[id]/route.ts");
  const { POST: fork } = await jiti.import("../app/api/sessions/[id]/fork/route.ts");
  const { POST: continueInProject } = await jiti.import("../app/api/sessions/[id]/continue-in-project/route.ts");
  const { getAllowedFileRoots, allowFileRoot, isCwdAllowed, normalizeSlashes } = await jiti.import("./file-access.ts");
  const { isFilePathReferencedBySession, isBashOutputPathReferencedBySession } = await jiti.import("./session-file-references.ts");
  const { NextRequest } = await jiti.import("next/server");
  const toIndex = cwd => index(new NextRequest(`http://localhost/api/file-index?${new URLSearchParams({ cwd, q: "fixture" })}`));
  const referencedFile = join(dir, "fixture.log");
  await writeFile(join(local, "fixture.txt"), "test");
  for (const cwd of [cloud, alias]) {
    assert.equal((await validate(post("cwd/validate", { cwd }))).status, 403);
  }
  const cloudId = await writeSession(agentDir, alias, referencedFile);
  const localId = await writeSession(agentDir, local, referencedFile);
  const context = { params: Promise.resolve({ id: cloudId }) };
  assert.equal((await agentCommand(post(`agent/${cloudId}`, { type: "prompt", message: "hello" }, { "x-forwarded-for": "192.0.2.10" }), context)).status, 403);
  assert.equal((await fork(post(`sessions/${cloudId}/fork`, {}), context)).status, 403);
  for (const authorize of [isFilePathReferencedBySession, isBashOutputPathReferencedBySession]) {
    assert.equal(await authorize(referencedFile, cloudId), false);
    assert.equal(await authorize(referencedFile, localId), true);
  }
  const roots = await getAllowedFileRoots();
  assert.equal(roots.has(normalizeSlashes(cloud)), false);
  assert.equal(roots.has(normalizeSlashes(alias)), false);
  assert.equal(roots.has(normalizeSlashes(local)), true);
  assert.equal(await isCwdAllowed(local), true);
  assert.equal(await isCwdAllowed(dir), false, "the shared gate cannot grant other local folders");
  assert.equal((await toIndex(dir)).status, 403, "indexing still needs the file allow-list");
  assert.equal((await validate(post("cwd/validate", { cwd: local }))).status, 200);
  const localIndex = await toIndex(local);
  assert.equal(localIndex.status, 200);
  assert.deepEqual((await localIndex.json()).matches, [{ path: "fixture.txt", isDir: false }]);

  // An independently allow-listed parent must not override the cloud check.
  allowFileRoot(dir);
  for (const cwd of [cloud, alias]) {
    assert.equal(await isCwdAllowed(cwd), false);
    assert.equal((await toIndex(cwd)).status, 403);
    assert.equal((await terminal(post("terminal", { cwd }))).status, 403);
    assert.equal((await continueInProject(post(`sessions/${cloudId}/continue-in-project`, { cwd }), context)).status, 403);
    assert.equal((await agentNew(post("agent/new", { cwd, type: "prompt", message: "hello" }))).status, 403);
  }
});

test("Worker storage stays outside local session, cwd and terminal entry points", async (t) => {
  const { dir, agentDir, local } = await fixture(t);
  const root = join(agentDir, "pi-web", "cloud");
  const link = join(dir, "worker-link");
  await mkdir(root, { recursive: true });
  await linkDirectory(root, link);
  const file = join(root, "session.jsonl");
  await writeFile(file, "");
  const { isWorkerCloudPath } = await jiti.import("./cloud-cwd.ts");
  const reader = await jiti.import("./session-reader.ts");
  const rpc = await jiti.import("./rpc-manager.ts");
  const { createSessionReplacementActions } = await jiti.import("./session-replacement.ts");
  const { createSubagentController } = await jiti.import("./subagent-runtime.ts");
  const { deleteSessions } = await jiti.import("./session-delete.ts");
  const { allowFileRoot } = await jiti.import("./file-access.ts");
  const { readFile } = await import("node:fs/promises");
  const { NextRequest } = await jiti.import("next/server");
  const index = await jiti.import("../app/api/file-index/route.ts");
  const localId = randomUUID();
  const localPath = join(local, "local.jsonl");
  reader.cacheSessionPath(localId, localPath);
  assert.equal(await reader.resolveSessionPath(localId), localPath);
  assert.equal(isWorkerCloudPath(local), false);
  allowFileRoot(dir);
  for (const cwd of [root, link, ...(process.platform === "win32" ? [root.toUpperCase()] : [])]) {
    const path = join(cwd, "session.jsonl");
    const id = randomUUID();
    assert.equal(isWorkerCloudPath(path), true);
    assert.equal(isWorkerCloudPath(join(cwd, "not-created", "file")), true);
    assert.equal(isCloudCwd(cwd), true);
    reader.cacheSessionPath(id, path);
    assert.equal(await reader.resolveSessionPath(id), null);
    assert.equal(await reader.resolveSessionIdByPath(path), undefined);
    assert.throws(() => reader.openSessionManager(path), /Worker/);
    assert.throws(() => reader.openSessionManager(path, { mutable: true }), /Worker/);
    assert.equal(reader.readSessionHeader(path), null);
    await assert.rejects(createSessionReplacementActions({}).switchSession(path), /Worker/);
    await assert.rejects(rpc.startRpcSession(id, path), /Worker/);
    await assert.rejects(rpc.startRpcSession(id, "", cwd), /Worker/);
    await assert.rejects(rpc.setRpcSessionTools(id, path), /Worker/);
    await assert.rejects(rpc.setRpcChatUnlock(id, path, false), /Worker/);
    const controller = createSubagentController({ getSession: () => undefined, resolveSessionPath: async () => path });
    assert.equal(await controller.get(id), null);
    assert.deepEqual((await deleteSessions([id])).missing, [id]);
    for (const route of ["cwd/validate", "agent/new", "terminal"]) {
      const { POST } = await jiti.import(`../app/api/${route}/route.ts`);
      assert.equal((await POST(post(route, { cwd, type: "prompt", message: "hello" }))).status, 403);
    }
    assert.equal((await index.GET(new NextRequest(`http://localhost/api/file-index?${new URLSearchParams({ cwd })}`))).status, 403);
    assert.equal(await readFile(file, "utf8"), "");
  }
});

test("cached catalogue and path hits recheck a project junction after it moves", async (t) => {
  const { agentDir, local } = await fixture(t);
  const { listAllSessions, resolveSessionPath, resolveSessionIdByPath } = await jiti.import("./session-reader.ts");
  const id = await writeSession(agentDir, local, "file");
  const project = join(agentDir, "sessions", "fixture");
  const root = join(agentDir, "pi-web", "cloud");
  const { rename } = await import("node:fs/promises");
  await mkdir(dirname(root), { recursive:true });
  const row = (await listAllSessions({ force:true })).find(session => session.id === id);
  assert.ok(row);
  await rename(project, root);
  await linkDirectory(root, project);
  assert.equal(await resolveSessionPath(id), null);
  assert.equal(await resolveSessionIdByPath(row.path), undefined);
  assert.equal((await listAllSessions({ allowStale:true })).some(session => session.id === id), false);
  assert.equal((await listAllSessions({ force:true })).some(session => session.id === id), false);
});
