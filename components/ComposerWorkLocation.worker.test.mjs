import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { requestWorker, sameOpenWorkerPR, workerErrorDetail, workerMergeIntent, workerPRUrl, workerStartMode } = await createJiti(import.meta.url).import("./worker-task-client.ts");

test("Worker 0.6 sends exactly one workspace mode; legacy Workers still admit GitHub only", () => {
  const folder = "pi-workspace/a2b98d42-0246-4b3f-9f25-4d534bf012db";
  const scratch = "pi-scratch/70f6a65c-e080-4f92-be53-3e3fb9735db6";
  for (const version of [undefined, "0.4.9", "0.5.9", "0.6.0-dev", "invalid"]) {
    assert.deepEqual(workerStartMode("owner/repo", version), {});
    assert.equal(workerStartMode(folder, version), null);
    assert.equal(workerStartMode(scratch, version), null);
  }
  for (const version of ["0.6.0", "1.0.0"]) {
    assert.deepEqual(workerStartMode("owner/repo", version), { manualBranch: true });
    assert.deepEqual(workerStartMode(folder, version), { workspaceKind: "folder" });
    assert.deepEqual(workerStartMode(scratch, version), { workspaceKind: "scratch" });
    assert.deepEqual(workerStartMode("pi-workspace/not-a-uuid", version), { manualBranch: true });
    assert.deepEqual(workerStartMode("pi-scratch/ordinary-repo", version), { manualBranch: true });
    assert.equal(workerStartMode(folder.toUpperCase(), version), null);
    assert.equal(workerStartMode(scratch + "/extra", version), null);
    assert.equal(workerStartMode(folder + "\n", version), null);
  }
});

test("Worker recognizes only exact merge commands", () => {
  assert.deepEqual(workerMergeIntent("  /merge\n"), {});
  assert.deepEqual(workerMergeIntent("合并 PR #123"), { number: 123 });
  assert.deepEqual(workerMergeIntent("合并 PR"), {});
  assert.deepEqual(workerMergeIntent("帮我合并PR"), {});
  assert.equal(workerMergeIntent("不要合并 PR"), "blocked");
  assert.deepEqual(workerMergeIntent("合併 PR #123"), { number: 123 });
  for (const prompt of ["/merge 123", "合并 PR #0123", "合并 PR #9007199254740992", "please merge PR #123", "draft\n/merge", "gh pr merge 123", "（／merge）", "请将 #123 合并", "squash this pull request"]) {
    assert.equal(workerMergeIntent(prompt), "blocked", prompt);
  }
  assert.equal(workerMergeIntent("Review the diff and explain it."), null);
});

test("Worker merge requires the same open PR and HEAD and only links to GitHub", () => {
  const open = { number: 123, head: "a".repeat(40), url: "https://github.com/example-org/example/pull/123", state: "open" };
  assert.equal(sameOpenWorkerPR(open, { ...open }), true);
  assert.equal(sameOpenWorkerPR(open, { ...open, head: "b".repeat(40) }), false);
  assert.equal(sameOpenWorkerPR(open, { ...open, number: 124 }), false);
  assert.equal(sameOpenWorkerPR(open, { ...open, state: "merged" }), false);
  assert.equal(workerPRUrl("javascript:alert(1)"), undefined);
  assert.equal(workerPRUrl("https://github.com.example.org/x/y/pull/1"), undefined);
  assert.equal(workerPRUrl(open.url), open.url);
});

test("Worker transport distinguishes HTTP failures, malformed responses and returned task errors", async (t) => {
  const signal = new AbortController().signal;
  const data = { id: "task", repo: "owner/repo", base: "main", branch: "main", model: "provider/model", state: "failed", output: "", error: "Worker task failed" };
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json(data));
  assert.deepEqual(await requestWorker("server-one", "status", { id: "task" }, signal), data);
  const [url, request] = mock.mock.calls[0].arguments;
  assert.equal(url, "/api/cloud/worker");
  assert.equal(request.method, "POST");
  assert.equal(request.headers["x-pi-cloud"], "status");
  assert.equal(request.cache, "no-store");
  assert.deepEqual(JSON.parse(request.body), { serverId: "server-one", action: "status", id: "task" });
  mock.mock.mockImplementation(async () => Response.json({ error: "SSH unavailable" }, { status: 503 }));
  await assert.rejects(requestWorker("server-one", "status", { id: "task" }, signal), /SSH unavailable/);
  mock.mock.mockImplementation(async () => Response.json({ ...data, id: "different-task" }));
  await assert.rejects(requestWorker("server-one", "status", { id: "task" }, signal), { name: "Error" });
});

test("Worker UI classifies transport failures independently of the server's error text", async (t) => {
  const controller = new AbortController();
  const mock = t.mock.method(globalThis, "fetch");
  const request = () => requestWorker("server-one", "probe", {}, controller.signal);
  for (const status of [502, 503]) {
    mock.mock.mockImplementation(async () => Response.json({ error: "Unavailable" }, { status }));
    await assert.rejects(request(), error => workerErrorDetail(error).transport === "probe");
  }
  for (const failure of [new TypeError("Failed to fetch"), new DOMException("Timed out", "TimeoutError")]) {
    mock.mock.mockImplementation(async () => { throw failure; });
    await assert.rejects(request(), error => workerErrorDetail(error).transport === "probe");
  }
  controller.abort();
  await assert.rejects(request(), { name: "AbortError" });
});

test("Worker UI keeps host-key and USB transport failures distinct from a plain offline server", async (t) => {
  const mock = t.mock.method(globalThis, "fetch");
  const request = () => requestWorker("server-one", "probe", {}, new AbortController().signal);
  // app/api/cloud/worker/route.ts answers 502 with sshIssue for HostIssue.
  for (const sshIssue of ["host-key", "missing-alias", "usb-setup", "usb-device", "usb-host-key-alias"]) {
    mock.mock.mockImplementation(async () => Response.json({ error: "Transport failure", sshIssue }, { status: 502 }));
    await assert.rejects(request(), error => workerErrorDetail(error).sshIssue === sshIssue);
  }
  mock.mock.mockImplementation(async () => Response.json({ error: "Unavailable", sshIssue: "anything-else" }, { status: 502 }));
  await assert.rejects(request(), error => workerErrorDetail(error).sshIssue === undefined && workerErrorDetail(error).transport === "probe");
});

test("Worker UI keeps server errors and malformed responses separate from transport failures", async (t) => {
  const mock = t.mock.method(globalThis, "fetch");
  const request = () => requestWorker("server-one", "probe", {}, new AbortController().signal);
  mock.mock.mockImplementation(async () => Response.json({ error: "Unavailable" }, { status: 409 }));
  await assert.rejects(request(), error => workerErrorDetail(error).message === "Unavailable");
  mock.mock.mockImplementation(async () => new Response("invalid JSON"));
  await assert.rejects(request(), error => workerErrorDetail(error).message === "");
});
