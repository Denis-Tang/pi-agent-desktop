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
const { workerSessionId, HISTORY_READ_WAIT_MS } = await jiti.import("./worker-chat.ts");
const { workerProjectCwd, workerSessionMirrorPath } = await jiti.import("./worker-chat-paths.ts");
const ref = { serverId: randomUUID(), taskId: randomUUID() };
const id = workerSessionId(ref);
const row = { ...ref, id, repo: "owner/repo", serverName: "test", branch: "work", base: "main",
  model: "faux", state: "running", offline: false, title: "Hello", updatedAt: "2026-12-01T00:00:00Z" };
const path = workerSessionMirrorPath(ref.serverId, ref.taskId);
const cwd = workerProjectCwd(ref.serverId, row.repo);
const timestamp = row.updatedAt;
const header = { type: "session", id: randomUUID(), version: 3, timestamp, cwd: "/remote-only" };
const messages = [
  { role: "user", content: "你好" },
  { role: "assistant", content: [{ type: "thinking", thinking: "plan" }] },
  { role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "image", mimeType: "image/png", data: "AQ==" }] },
  { role: "user", content: "invisible" },
];
const lines = [header, ...messages.map((message, i) => ({
  type: "message", timestamp, id: String(i+1), parentId: i ? String(i) : null, message: { ...message, timestamp: i },
}))].map(value => JSON.stringify(value) + "\n");
const size = Buffer.byteLength(lines.join(""));
await mkdir(dirname(path), { recursive: true });
await writeFile(path, lines.join(""));
const visible = size - 1;
let bytes = visible;
const sent = [];
const listeners = new Set();
const proxy = {
  ref, isStreaming: false, streamingMessage: null,
  isRunning: () => row.state === "running",
  runState: () => ({ isRunning: proxy.isRunning() }),
  ready: async ms => assert.equal(ms, HISTORY_READ_WAIT_MS),
  visibleBytes: () => bytes,
  onEvent: () => () => {},
  send: async cmd => { sent.push(cmd); return { isRunning: proxy.isRunning() }; },
};
const core = globalThis.__workerSessionTest = {
  listWorkerSessions: async () => [row],
  runningWorkerSessionIds: () => proxy.isRunning() ? [id] : [],
  workerSessionRef: async key => key === id ? ref : undefined,
  onWorkerSessionsChanged: fn => { listeners.add(fn); return () => listeners.delete(fn); },
  getWorkerSessionProxy: () => proxy,
  peekWorkerSessionProxy: () => proxy,
  syncWorkerSessionMirror: async () => ({ path, size, offline: false }),
};
async function call(route, method = "GET", body, query = "", relay = false, entryId = "2") {
  const api = await jiti.import(`../app/api/${route}/route.ts`);
  const req = new Request("http://localhost/api/" + route.replace("[id]", id) + query, {
    method, headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json",
      "x-pi-cloud": "status", ...(relay ? { "x-pi-relay-mark": "test" } : {}) },
    body: JSON.stringify(body),
  });
  const res = await api[method](req, { params: Promise.resolve({ id, entryId }) });
  noLocal();
  return res;
}
const session = "sessions/[id]";
const agent = "agent/[id]";
const entries = session + "/entries/[entryId]/";
test("the retired chat permission endpoint cannot start a local Worker session", async () => {
  await assert.rejects(readFile(new URL("../app/api/sessions/[id]/chat-access/route.ts", import.meta.url)), { code: "ENOENT" });
  noLocal();
});
const denied = [
  [session,"PATCH"], [session,"DELETE"],
  ...["fork","continue-in-project","auto-name"].map(name => [session+"/"+name,"POST"]),
  [session+"/reference","GET"], [session+"/export","GET"], [agent+"/bash-output","GET"],
  ["cloud/sessions/[id]","GET"], ["cloud/sessions/[id]","POST"], ["cloud/sessions","POST",{ sessionId: id }],
  ["chat-folder/reveal","POST",{ sessionId: id }], ["sessions/delete","POST",{ ids: ["local",id] }],
  [agent,"POST",{ type: "set_tools" }], [session+"/context","GET",undefined,"?leafId=1"],
];
for (const [route, method, body = method === "GET" ? undefined : {}, query = ""] of denied) {
  test(method+" "+route+" rejects Worker sessions", async () => {
    const res = await call(route, method, body, query);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "worker_session");
    assert.equal((await call(route, method, body, query, true)).status, 403);
  });
}
test("all Worker reads and commands deny relays, old Workers and missing registrations", async () => {
  for (const [route, method = "GET", body] of [[session],[session+"/context"],[session+"/state"],
    [entries+"thinking"],[entries+"tool-result-image"],[agent],[agent,"POST",{ type: "get_state" }],
    [agent+"/lease","POST"],[agent+"/events"]]) {
    assert.equal((await call(route, method, body, "?blockIndex=0", true)).status, 403, route);
    row.workerOutdated = true;
    try {
      const res = await call(route, method, body, "?blockIndex=0");
      assert.equal(res.status, 409, route);
      assert.equal((await res.json()).code, "worker_outdated");
    } finally { delete row.workerOutdated; }
  }
  const lookup = core.workerSessionRef;
  core.workerSessionRef = async () => undefined;
  try {
    for (const route of [session,agent,agent+"/events"]) assert.equal((await call(route)).status,404);
  } finally { core.workerSessionRef = lookup; }
});
test("session list, polling and events include Worker changes locally only", async () => {
  for (const route of ["sessions","agent/running","agent/running/events"]) {
    for (const relay of [false,true]) {
      const res = await call(route, "GET", undefined, "", relay);
      const reader = route.endsWith("events") && res.body.getReader();
      const frame = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
      try {
        const payload = reader ? await frame() : await res.json();
        assert.deepEqual(payload.runningSessionIds, relay ? [] : [id]);
        if (route === "sessions") {
          assert.equal(payload.sessions.length, relay ? 0 : 1);
          if (!relay) {
            const info = payload.sessions[0];
            assert.equal(info.id,id);
            assert.equal(info.source,"worker");
            assert.equal(info.cwd,cwd);
            assert.equal(info.path,path);
          }
        }
        if (reader && !relay) {
          assert.ok(listeners.size);
          row.state = "completed";
          for (const fn of listeners) fn();
          assert.deepEqual((await frame()).runningSessionIds, []);
        }
      } finally {
        row.state = "running";
        if (reader) await reader.cancel();
      }
      assert.equal(listeners.size,0);
    }
  }
});
test("a moving watermark is sampled after sync and only complete lines are visible", async t => {
  bytes = 1;
  const mins = [];
  t.mock.method(core,"syncWorkerSessionMirror", async (_,opts) => {
    assert.equal(opts.waitMs,HISTORY_READ_WAIT_MS);
    mins.push(opts.minBytes);
    bytes = mins.length === 1 ? 2 : visible;
    return { path, size, offline: false };
  });
  const data = await (await call(session,"GET",undefined,"?tree=summary")).json();
  assert.deepEqual(mins,[1,2,visible]);
  assert.equal(data.sessionId,id);
  assert.equal(data.info.id,id);
  assert.equal(data.info.cwd,cwd);
  assert.equal(data.info.worker.repo,row.repo);
  assert.equal(data.leafId,"3");
  assert.equal(data.context.messages.length,3);
  assert.ok(!JSON.stringify(data).includes("invisible"));
  assert.ok(!JSON.stringify(data).includes("/remote-only"));
});
test("current branch paging and lazy entries respect visibility", async () => {
  const page = await (await call(session+"/context","GET",undefined,"?tail=1&before=2")).json();
  assert.equal(page.leafId,"3");
  assert.deepEqual(page.context.entryIds,["1"]);
  assert.deepEqual(await (await call(entries+"thinking","GET",undefined,"?blockIndex=0")).json(),{ thinking:"plan" });
  const image = await call(entries+"tool-result-image","GET",undefined,"?blockIndex=0",false,"3");
  assert.deepEqual([...new Uint8Array(await image.arrayBuffer())],[1]);
  bytes = Buffer.byteLength(lines.slice(0,2).join(""));
  try { assert.equal((await call(entries+"thinking","GET",undefined,"?blockIndex=0")).status,404); }
  finally { bytes = visible; }
});
test("idle mirror, empty offline and failed reads", async t => {
  row.state = "completed";
  t.after(() => { row.state = "running"; });
  assert.equal((await (await call(session)).json()).leafId,"4");
  t.mock.method(core,"syncWorkerSessionMirror",async () => ({ path:null,size:0,offline:true }));
  const empty = await (await call(session)).json();
  assert.deepEqual(empty.context.messages,[]);
  assert.equal(empty.offline,true);
  core.syncWorkerSessionMirror.mock.mockImplementation(async () => { throw Error("private detail"); });
  const failed = await call(session);
  assert.ok(!failed.ok);
  assert.doesNotMatch(await failed.text(),/private detail/);
  assert.equal(await readFile(path,"utf8"),lines.join(""));
});
test("agent status, session state, lease, stream, abort and get_state use the proxy", async () => {
  for (const route of [agent,session+"/state"]) assert.equal((await (await call(route)).json()).state.isRunning,true);
  assert.equal((await (await call(agent+"/lease","POST")).json()).running,true);
  for (const type of ["abort","get_state"]) {
    assert.equal((await (await call(agent,"POST",{type})).json()).success,true);
    assert.equal(sent.at(-1).type,type);
  }
  const reader = (await call(agent+"/events")).body.getReader();
  try {
    const decode = async () => new TextDecoder().decode((await reader.read()).value);
    const first = await decode();
    const frame = first.startsWith(":") ? await decode() : first;
    const connected = JSON.parse(frame.slice(6));
    assert.equal(connected.type, "connected");
    assert.equal(connected.sessionId, id);
  }
  finally { await reader.cancel(); }
});
test("prompt rejections restore drafts and image-only prompts preserve a UUID", async t => {
  t.after(() => { row.state = "running"; });
  const prompt = body => call(agent,"POST",{ type:"prompt",...body });
  async function rejected(body) {
    const res = await prompt(body);
    assert.ok(!res.ok);
    const data = await res.json();
    assert.equal(data.accepted,false);
    assert.equal(data.code,"prompt_rejected");
    assert.doesNotMatch(JSON.stringify(data),/private detail/);
  }
  // Running is the Worker's call: the cached row lags a run that ended unwatched
  // (real phone, 2026-12-18), so a prompt still reaches the proxy.
  const reached = sent.length;
  assert.ok((await prompt({ message:"busy" })).ok);
  assert.equal(sent.length, reached + 1);
  assert.equal(sent.at(-1).streamingBehavior, undefined);
  for (const streamingBehavior of ["steer", "followUp"]) {
    assert.ok((await prompt({ message:"busy", streamingBehavior })).ok);
    assert.equal(sent.at(-1).streamingBehavior, streamingBehavior);
  }
  const delivered = sent.length;
  for (const streamingBehavior of ["follow_up", true, null]) await rejected({ message:"busy", streamingBehavior });
  assert.equal(sent.length, delivered);
  row.state = "completed";
  await rejected({ message:"" });
  await rejected({ message:"bad", images:[{}] });
  const requestId = randomUUID();
  assert.ok((await prompt({ message:"", images:[{ data:"AQ==",mimeType:"image/png" }], requestId })).ok);
  assert.equal(sent.at(-1).requestId,requestId);
  assert.ok((await prompt({message:"ok",requestId:"bad"})).ok);
  assert.equal(sent.at(-1).requestId,undefined);
  t.mock.method(proxy,"send",async () => ({ accepted:false,error:"private detail" }));
  await rejected({message:"no"});
  await rejected({ message: "no", streamingBehavior: "followUp" });
  proxy.send.mock.mockImplementation(async () => { throw Error("private detail"); });
  const unconfirmed = await prompt({ message: "unknown result", streamingBehavior: "steer" });
  assert.equal(unconfirmed.status, 503);
  assert.deepEqual(await unconfirmed.json(), { error: "Worker unavailable" });
});
test("stats, artifacts and file references skip Worker history", async () => {
  assert.deepEqual(await (await call("sessions/stats","POST",{ ids:[id] })).json(),{ stats:{} });
  assert.equal((await call("artifacts/item","GET",undefined,"?identifier=test&session="+id)).status,404);
  const refs = await jiti.import("./session-file-references.ts");
  assert.equal(await refs.isFilePathReferencedBySession(path,id),false);
  const { deleteSessions } = await jiti.import("./session-delete.ts");
  await assert.rejects(deleteSessions([id]), /Worker/);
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
});

test("state includes the proxy streaming snapshot while the message is still off disk", async () => {
  proxy.isStreaming = true;
  proxy.streamingMessage = { role: "assistant", content: [{type:"text",text:"in progress"}] };
  try {
    const { state } = await (await call(session+"/state")).json();
    assert.equal(state.isStreaming, true);
    assert.deepEqual(state.streamingMessage,proxy.streamingMessage);
  } finally {
    proxy.isStreaming = false;
    proxy.streamingMessage = null;
  }
});
