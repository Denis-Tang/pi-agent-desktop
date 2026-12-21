import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, test, mock } from "node:test";
import { createJiti } from "jiti";

const home = await mkdtemp(join(tmpdir(), "worker-entry-"));
process.env.PI_AGENT_HOME = home;
process.env.PI_CODING_AGENT_DIR = join(home, "agent");
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const rpc = await jiti.import("./rpc-manager.ts");
const start = mock.method(rpc, "startRpcSession", () => assert.fail("local start"));
function noLocal() {
  assert.equal(start.mock.callCount(), 0);
  assert.deepEqual(rpc.getRpcSessionInfos(), []);
}
afterEach(noLocal);
after(async () => {
  delete globalThis.__workerSessionTest;
  await rm(home, { recursive: true, force: true });
});
const { workerSessionId } = await jiti.import("./worker-chat.ts");
const { workerSessionMirrorPath } = await jiti.import("./worker-chat-paths.ts");
const ref = { serverId: randomUUID(), taskId: randomUUID() };
const id = workerSessionId(ref);
const path = workerSessionMirrorPath(ref.serverId, ref.taskId);
const header = { type: "session", id, version: 3, timestamp: "2026-12-01T00:00:00Z", cwd: "/remote-only" };
const history = [header, { type: "message", id: "1", parentId: null, message: { role: "user", content: "worker private history" } }]
  .map(line => JSON.stringify(line) + "\n").join("");
await mkdir(dirname(path), { recursive: true });
await writeFile(path, history);
const calls = [];
globalThis.__workerSessionTest = Object.fromEntries([
  "listWorkerSessions", "runningWorkerSessionIds", "workerSessionRef", "onWorkerSessionsChanged",
  "getWorkerSessionProxy", "peekWorkerSessionProxy", "syncWorkerSessionMirror",
].map(name => [name, () => { calls.push(name); throw Error("Worker invoked: " + name); }]));
async function call(route, method = "GET", body, query = "", relay = false, entryId = "1") {
  const api = await jiti.import(`../app/api/${route}/route.ts`);
  const req = new Request("http://localhost/api/" + route.replace("[id]", id) + query, {
    method, headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json",
      "x-pi-cloud": "status", ...(relay ? { "x-pi-relay-mark": "test" } : {}) },
    body: JSON.stringify(body),
  });
  return api[method](req, { params: Promise.resolve({ id, entryId }) });
}
const session = "sessions/[id]";
const agent = "agent/[id]";
const entries = session + "/entries/[entryId]/";
test("the retired chat permission endpoint cannot start a local Worker session", async () => {
  for (const route of ["sessions/[id]/chat-access", "cloud/sessions", "cloud/sessions/[id]"]) {
    await assert.rejects(readFile(new URL(`../app/api/${route}/route.ts`, import.meta.url)), { code: "ENOENT" });
  }
});
const denied = [
  [session,"GET"], [session,"PATCH"], [session,"DELETE"],
  ...["fork","continue-in-project","auto-name"].map(name => [session+"/"+name,"POST"]),
  [session+"/reference","GET"], [session+"/export","GET"], [agent+"/bash-output","GET"],
  ["chat-folder/reveal","POST",{ sessionId: id }], ["sessions/delete","POST",{ ids: ["local",id] }],
  [agent,"GET"], [agent,"POST",{ type: "set_tools" }], [agent,"POST",{ type: "prompt", message: "hello" }],
  [agent,"POST",{ type: "abort" }], [agent+"/lease","POST"], [agent+"/events","GET"],
  [session+"/context","GET",undefined,"?leafId=1"], [session+"/state","GET"],
  [entries+"thinking","GET",undefined,"?blockIndex=0"], [entries+"tool-result-image","GET",undefined,"?blockIndex=0"],
];
for (const [route, method, body = method === "GET" ? undefined : {}, query = ""] of denied) {
  test(method+" "+route+" rejects Worker sessions without dispatch or local fallback", async () => {
    const res = await call(route, method, body, query);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "worker_session");
    assert.equal((await call(route, method, body, query, true)).status, 403);
    assert.deepEqual(calls, []);
    assert.equal(await readFile(path, "utf8"), history);
  });
}
test("session list, polling and events exclude Worker history and do not collect Workers", async () => {
  for (const route of ["sessions", "agent/running", "agent/running/events"]) {
    for (const relay of [false, true]) {
      const res = await call(route, "GET", undefined, "", relay);
      assert.equal(res.status, 200);
      const reader = route.endsWith("events") ? res.body.getReader() : null;
      try {
        const payload = reader ? JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6)) : await res.json();
        assert.deepEqual(payload.runningSessionIds, []);
        if (route === "sessions") {
          assert.ok(!payload.sessions.some(row => row.id === id || row.path === path));
          assert.doesNotMatch(JSON.stringify(payload), /worker private history|remote-only/);
        }
      } finally { if (reader) await reader.cancel(); }
    }
  }
  assert.deepEqual(calls, []);
  assert.equal(await readFile(path, "utf8"), history);
});
test("stats, artifacts and file references skip Worker history", async () => {
  assert.deepEqual(await (await call("sessions/stats","POST",{ ids:[id] })).json(),{ stats:{} });
  assert.equal((await call("artifacts/item","GET",undefined,"?identifier=test&session="+id)).status,404);
  const refs = await jiti.import("./session-file-references.ts");
  assert.equal(await refs.isFilePathReferencedBySession(path,id),false);
  const { deleteSessions } = await jiti.import("./session-delete.ts");
  await assert.rejects(deleteSessions([id]), /Worker/);
  assert.equal(await readFile(path, "utf8"), history);
});
test("recursive deletes reject Worker descendants before touching the parent", async () => {
  const parent = randomUUID();
  const dir = join(home, "local");
  const parentPath = join(dir, "parent.jsonl");
  const child = join(dir, "child.jsonl");
  const data = { version: 1, parentSessionId: parent, parentSessionPath: parentPath };
  await mkdir(dir);
  await writeFile(parentPath, JSON.stringify({ ...header, id: parent, cwd: dir })+"\n");
  await writeFile(child, [ { ...header, id, cwd: dir, parentSession: parentPath },
    { type:"custom", customType:"pi-web:subagent", data } ].map(x => JSON.stringify(x)).join("\n")+"\n");
  const { cacheSessionPath } = await jiti.import("./session-reader.ts");
  cacheSessionPath(parent,parentPath);
  const { DELETE } = await jiti.import("../app/api/sessions/[id]/route.ts");
  const res = await DELETE(new Request("http://localhost/", {method:"DELETE", headers:{host:"localhost"}}),
    { params:Promise.resolve({id:parent}) });
  assert.equal(res.status,409);
  assert.equal((await res.json()).code,"worker_session");
  assert.equal((await call("sessions/delete","POST",{ ids:[parent] })).status,409);
  assert.equal(JSON.parse(await readFile(parentPath,"utf8")).id,parent);
  assert.equal(JSON.parse((await readFile(child,"utf8")).split("\n")[0]).id,id);
});
test("direct file reads and upload checks cannot use an allowed ancestor to access mirrors", async () => {
  const { NextRequest } = await jiti.import("next/server");
  const files = await jiti.import("../app/api/files/[...path]/route.ts");
  const { allowFileRoot } = await jiti.import("./file-access.ts");
  allowFileRoot(home);
  for (const method of ["GET","POST"]) {
    const target = method === "GET" ? path : dirname(path);
    const req = new NextRequest("http://localhost/api/files/?sessionId="+id+"&type="+(method === "GET"?"raw":"upload-check"), {
      method, headers:{ host:"localhost", "content-type":"application/json" },
      body:method === "GET" ? undefined : JSON.stringify({fileNames:["session.jsonl"]}),
    });
    const res = await files[method](req, { params:Promise.resolve({path:target.replaceAll("\\","/").split("/")}) });
    assert.equal(res.status,403,method);
  }
  for (const [route,method,body,query] of [["sessions/stats","POST",{ids:[id]}],["artifacts/item","GET",undefined,"?session="+id]]) {
    assert.equal((await call(route,method,body,query,true)).status,403);
  }
  assert.equal(await readFile(path, "utf8"), history);
});
