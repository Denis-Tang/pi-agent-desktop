import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, test } from "node:test";
import { createJiti } from "jiti";

const calls = [];
const responses = [];
const originalExecFile = childProcess.execFile;
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
let repos, branches;
try {
  childProcess.execFile = (command, args, options, callback) => {
    calls.push({ command, args, options });
    const response = responses.shift();
    if (response === undefined || response instanceof Error) callback(response ?? new Error("Unexpected gh request"));
    else callback(null, { stdout: response });
  };
  syncBuiltinESMExports();
  repos = await jiti.import("./route.ts");
  branches = await jiti.import("../branches/route.ts");
} finally {
  childProcess.execFile = originalExecFile;
  syncBuiltinESMExports();
}

afterEach(() => {
  assert.equal(responses.length, 0, "all expected CLI responses were used");
  calls.length = 0;
  responses.length = 0;
});

function request(path, headers = {}, signal) {
  return new Request(`http://localhost/api/cloud/${path}`, {
    headers: { host: "localhost", "x-pi-cloud": "status", ...headers }, signal,
  });
}

function ghRest(body, { hasMore = false } = {}) {
  const link = hasMore ? 'Link: <https://api.github.com/?page=2>; rel="next", <https://api.github.com/?page=3>; rel="last"\r\n' : "";
  return `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n${link}\r\n${JSON.stringify(body)}\r\n`;
}

function repoMetadata(full_name, fields = {}) {
  return ghRest({ full_name, archived: false, disabled: false, private: false, visibility: "public", permissions: { pull: true }, ...fields });
}

function ghStatus(code) {
  return Object.assign(new Error("private CLI diagnostic"), { stdout: `HTTP/2.0 ${code}\r\n\r\n` });
}

function ghRefs(names, defaultBranch, firstIndex = 0) {
  return JSON.stringify({ data: { repository: {
    defaultBranchRef: defaultBranch ? { name: defaultBranch } : null,
    refs: { edges: names.map((name, index) => ({ cursor: `ref:${firstIndex + index}`, node: { name } })) },
  } } });
}

const login = (name) => JSON.stringify([name]);
const cmdPaths = () => calls.map(({ command, args, options }) => {
  assert.equal(command, "gh");
  assert.deepEqual(args.slice(0, 3), ["api", "--hostname", "github.com"]);
  assert.equal(args.includes("--paginate"), false);
  assert.doesNotMatch(args[3], /^user\/repos(?:\?|$)/);
  assert.equal(options.shell, undefined);
  assert.ok(options.signal instanceof AbortSignal);
  return args[3];
});

function assertOwnSearch(path, query, account, page) {
  const url = new URL(path, "https://api.github.com");
  assert.equal(url.pathname, "/search/repositories");
  assert.equal(url.searchParams.get("q"), `"${query}" in:name user:${account} archived:false fork:true`);
  assert.equal(url.searchParams.get("page"), String(page));
  assert.equal(url.searchParams.get("per_page"), "25");
}

test("both pickers require intentional local requests even when the query is empty", async () => {
  for (const headers of [{ "x-pi-cloud": "" }, { "x-forwarded-for": "10.0.0.1" }, { origin: "https://example.org" }]) {
    for (const [route, path] of [[repos, "repos"], [branches, "branches?repo=owner/project"]]) {
      const res = await route.GET(request(path, headers));
      assert.equal(res.status, 403);
      assert.equal(await res.text(), "");
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
  }
  assert.equal(calls.length, 0);
});

test("blank searches and user-supplied GitHub qualifiers never reach the CLI", async () => {
  for (const q of ["", "  ", "org:microsoft", '"test" user:other', "-user:me", "x&per_page=1", "https://github.com/some/project"]) {
    const res = await repos.GET(request(`repos?q=${encodeURIComponent(q)}`));
    assert.deepEqual(await res.json(), { repos: [], hasMore: false });
  }
  assert.equal(calls.length, 0);
});

test("keywords go to GitHub scoped to the authenticated login, with no repository enumeration", async () => {
  responses.push(login("Real-Viewer"), ghRest(["Real-Viewer/OR", "public-org/OR", "Real-Viewer/ignore.git"], { hasMore: true }),
    login("Next-Viewer"), ghRest(["Next-Viewer/Needle"]));
  const req = request("repos?q=OR&page=2&owner=public-org");
  const res = await repos.GET(req);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), { repos: ["Real-Viewer/OR"], hasMore: true });
  assert.deepEqual(await (await repos.GET(request("repos?q=needle"))).json(), { repos: ["Next-Viewer/Needle"], hasMore: false });
  const paths = cmdPaths();
  assert.equal(paths.length, 4);
  assert.equal(paths[0], "user");
  assertOwnSearch(paths[1], "or", "real-viewer", 2);
  assert.equal(paths[2], "user");
  assertOwnSearch(paths[3], "needle", "next-viewer", 1);
  assert.equal(calls[1].options.signal, req.signal);
  assert.match(calls[1].args[6], /\.archived == false and \.disabled == false/);
});

test("an exact repository performs a single live metadata lookup and validates authority", async () => {
  const cases = [
    ["mine-user/own", repoMetadata("Mine-User/Own"), ["Mine-User/Own"]],
    ["ext-team/private", repoMetadata("Ext-Team/Private", { private: true, visibility: "private" }), ["Ext-Team/Private"]],
    ["ext-team/internal", repoMetadata("Ext-Team/Internal", { visibility: "internal" }), ["Ext-Team/Internal"]],
    ["ext-team/writable", repoMetadata("Ext-Team/Writable", { permissions: { pull: true, push: true } }), ["Ext-Team/Writable"]],
    ["ext-team/triage", repoMetadata("Ext-Team/Triage", { permissions: { triage: true } }), ["Ext-Team/Triage"]],
    ["ext-team/popular", repoMetadata("Ext-Team/Popular"), []],
    ["ext-team/unconfirmed", repoMetadata("Ext-Team/Unconfirmed", { permissions: { push: "true" } }), []],
    ["ext-team/missing", ghStatus(404), []],
    ["ext-team/archived", repoMetadata("Ext-Team/Archived", { private: true, archived: true }), []],
    ["ext-team/disabled", repoMetadata("Ext-Team/Disabled", { private: true, disabled: true }), []],
    ["ext-team/renamed", repoMetadata("Ext-Team/Other", { private: true }), []],
  ];
  for (const [name, metadata, expected] of cases) {
    responses.push(login("mine-user"), metadata);
    const r = await repos.GET(request(`repos?q=${encodeURIComponent(name)}`));
    assert.deepEqual(await r.json(), { repos: expected, hasMore: false }, name);
  }
  assert.deepEqual(cmdPaths(), cases.flatMap(([name]) => ["user", `repos/${name}`]));
});

test("exact lookup does not retain access after a collaborator loses permission", async () => {
  responses.push(login("same-user"), repoMetadata("Ext-Team/Project", { permissions: { maintain: true } }),
    login("same-user"), repoMetadata("Ext-Team/Project"));
  const search = () => repos.GET(request("repos?q=ext-team%2Fproject"));
  assert.deepEqual(await (await search()).json(), { repos: ["Ext-Team/Project"], hasMore: false });
  assert.deepEqual(await (await search()).json(), { repos: [], hasMore: false });
  assert.deepEqual(cmdPaths(), ["user", "repos/ext-team/project", "user", "repos/ext-team/project"]);
});

test("page 40 is the last repository page and higher page numbers never start gh", async () => {
  responses.push(login("limit-user"), ghRest(["limit-user/project"], { hasMore: true }));
  assert.deepEqual(await (await repos.GET(request("repos?q=project&page=40"))).json(), {
    repos: ["limit-user/project"], hasMore: false,
  });
  assertOwnSearch(cmdPaths()[1], "project", "limit-user", 40);
  for (const [route, path] of [[repos, "repos?q=project"], [branches, "branches?repo=owner/project"]]) {
    const res = await route.GET(request(`${path}&page=41`));
    assert.equal(res.status, 503);
  }
  assert.equal(calls.length, 2);
});

test("GitHub GraphQL filters branch refs and the next page starts at the cached cursor", async () => {
  const names = Array.from({ length: 29 }, (_, i) => `Releases/ref-${String(i + 1).padStart(2, "0")}`);
  const defaultBranch = names.at(-1);
  responses.push(ghRefs(names.slice(0, 27), defaultBranch), ghRefs(names.slice(24), defaultBranch, 24));
  const first = await branches.GET(request("branches?repo=org/branch-project&q=Releases%2F"));
  assert.deepEqual(await first.json(), { branches: [defaultBranch, ...names.slice(0, 24)], defaultBranch, hasMore: true });
  const next = await branches.GET(request("branches?repo=org/branch-project&q=Releases%2F&page=2"));
  assert.deepEqual(await next.json(), { branches: names.slice(24, -1), defaultBranch, hasMore: false });
  assert.deepEqual(cmdPaths(), ["graphql", "graphql"]);
  const [, , , , , operation, ...variables] = calls[0].args;
  assert.match(operation, /refs\(refPrefix: "refs\/heads\/", query: \$filter, first: 27, after: \$after/);
  assert.deepEqual(variables, ["-f", "owner=org", "-f", "name=branch-project", "-f", "filter=Releases/"]);
  assert.ok(calls[1].args.includes("after=ref:23"));
});

test("a direct request for branch page 40 is bounded and never promises page 41", async () => {
  for (let page = 0; page < 40; page++) {
    const start = page * 25;
    responses.push(ghRefs(Array.from({ length: 27 }, (_, i) => `feature-${start + i}`), "", start));
  }
  const res = await branches.GET(request("branches?repo=owner/branch-page-limit&q=feature&page=40"));
  assert.deepEqual(await res.json(), {
    branches: Array.from({ length: 25 }, (_, i) => `feature-${975 + i}`), defaultBranch: "", hasMore: false,
  });
  assert.deepEqual(cmdPaths(), Array(40).fill("graphql"));
  assert.ok(calls.at(-1).args.includes("after=ref:974"));
});

test("a missing branch match has no next page, and the default is not a phantom last page", async () => {
  const names = Array.from({ length: 24 }, (_, i) => `feature${i}`);
  responses.push(ghRefs([], "main"), ghRefs([...names, "trunk"], "trunk"));
  assert.deepEqual(await (await branches.GET(request("branches?repo=org/project&q=notfound"))).json(), {
    branches: [], defaultBranch: "main", hasMore: false,
  });
  assert.deepEqual(await (await branches.GET(request("branches?repo=org/last-default"))).json(), {
    branches: ["trunk", ...names], defaultBranch: "trunk", hasMore: false,
  });
  assert.deepEqual(cmdPaths(), ["graphql", "graphql"]);
});

test("empty repositories and a branch query resembling a CLI field are handled safely", async () => {
  responses.push(ghRefs([], ""), ghRefs(["@literal"], "main"));
  assert.deepEqual(await (await branches.GET(request("branches?repo=owner/empty"))).json(), { branches: [], defaultBranch: "", hasMore: false });
  assert.deepEqual(await (await branches.GET(request("branches?repo=owner/project&q=%40literal"))).json(), {
    branches: ["@literal"], defaultBranch: "main", hasMore: false,
  });
  assert.deepEqual(calls[1].args.slice(-2), ["-f", "filter=@literal"]);
});

test("invalid page/repository input or an invalid login never reaches GitHub search", async () => {
  for (const path of ["repos?q=project&page=0", "repos?q=project&page=1%26per_page%3D1", "repos?q=project&page=9007199254740992",
    "branches?repo=owner/project&page=-1", "branches?repo=owner/..", "branches?repo=owner/project%0A", "branches?repo=https://github.com/owner/project"]) {
    const res = await (path.startsWith("repos") ? repos : branches).GET(request(path));
    assert.equal(res.status, 503);
    assert.equal(await res.text(), "");
  }
  assert.equal(calls.length, 0);
  responses.push(login("broken user:other"));
  assert.equal((await repos.GET(request("repos?q=project"))).status, 503);
  assert.deepEqual(cmdPaths(), ["user"]);
});

test("CLI failures and malformed outputs return only an empty 503", async () => {
  responses.push(new Error("private gh error"), "internal diagnostic");
  for (const [route, path] of [[repos, "repos?q=project"], [branches, "branches?repo=org/project"]]) {
    const res = await route.GET(request(path));
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(await res.text(), "");
  }
});
