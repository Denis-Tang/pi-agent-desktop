import assert from "node:assert/strict";
import test from "node:test";
import { getGithubPage, readCloudProjectChoices, rememberRemoteProject } from "./composer-cloud-projects.ts";
import { workerWorkspaceKind as remoteWorkspaceKind } from "../lib/worker-projects.ts";

const folder = "pi-workspace/10000000-0000-4000-8000-000000000001";
const scratch = "pi-scratch/10000000-0000-4000-8000-000000000002";

function mockStorage(t) {
  let stored = JSON.stringify({
    recent: [["server-a", "example/old", "develop"], ["server-b", "example/new", "main"],
      ["legacy/global", "main"], ["server-a", "", "main"], ["server-a", "example/malformed", null]],
    bindings: [["/project", "example/local"], ["/broken", ""]],
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => stored, setItem: (_key, value) => { stored = value; } },
  });
  t.after(() => { delete globalThis.localStorage; });
}

test("recent projects keep the default ref and only deduplicate repositories on the same device", (t) => {
  mockStorage(t);
  rememberRemoteProject("server-a", "example/new", "");
  assert.deepEqual(readCloudProjectChoices(), {
    recent: [{ serverId: "server-a", repo: "example/new", branch: "" }, { serverId: "server-a", repo: "example/old", branch: "develop" },
      { serverId: "server-b", repo: "example/new", branch: "main" }],
    bindings: [["/project", "example/local"]],
  });
  rememberRemoteProject("server-a", "Example/NEW", "feature/change");
  rememberRemoteProject("server-a", folder, "");
  assert.deepEqual(readCloudProjectChoices().recent, [
    { serverId: "server-a", repo: folder, branch: "" }, { serverId: "server-a", repo: "Example/NEW", branch: "feature/change" },
    { serverId: "server-a", repo: "example/old", branch: "develop" }, { serverId: "server-b", repo: "example/new", branch: "main" },
  ]);
});

test("unready and scratch drafts are not remembered as projects", (t) => {
  mockStorage(t);
  const store = globalThis.localStorage.getItem();
  rememberRemoteProject("server-a", "", "");
  rememberRemoteProject("server-a", scratch, "");
  assert.equal(globalThis.localStorage.getItem(), store);
});

test("only exact synthetic workspace IDs are kept out of GitHub requests and results", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ repos: [folder, "pi-workspace/regular", scratch, "example/normal"] }));
  const signal = new AbortController().signal;
  assert.equal(remoteWorkspaceKind(folder), "folder");
  assert.equal(remoteWorkspaceKind(scratch), "scratch");
  for (const repo of [folder, scratch]) {
    assert.equal(await getGithubPage(repo, "", 1, signal), null);
    assert.equal(await getGithubPage(null, repo, 1, signal), null);
  }
  for (const repo of ["pi-workspace/regular", `other/${folder.split("/")[1]}`, `${scratch}/extra`, `${scratch}\n`]) {
    assert.equal(remoteWorkspaceKind(repo), undefined);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual((await getGithubPage(null, "example", 1, signal)).rows, ["pi-workspace/regular", "example/normal"]);
  assert.equal(fetch.mock.callCount(), 1);
});
