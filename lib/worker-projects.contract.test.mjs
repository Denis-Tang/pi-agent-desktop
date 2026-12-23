// worker/project.mjs (source of truth, deployed with the Worker) and
// lib/worker-projects.ts (desktop) must agree on P3's constants and validators.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";
import * as worker from "../worker/project.mjs";
import { validWorkerWorkspaceStart } from "../worker/tasks.mjs";

const jiti = createJiti(import.meta.url);
const desktop = await jiti.import("./worker-projects.ts");

test("desktop project constants mirror the worker", () => {
  for (const key of ["PROJECT_SCHEMA_VERSION", "MIN_PROJECT_WORKER_VERSION", "REPO_ENVIRONMENT_FILE", "MAX_SETUP_SCRIPT_BYTES",
    "SETUP_TIMEOUT_MS", "SETUP_LOG_TAIL_BYTES", "MAX_PROJECT_CHECKOUTS"]) assert.equal(desktop[key], worker[key], key);
  assert.deepEqual([...desktop.FINISH_BLOCKERS], [...worker.FINISH_BLOCKERS]);
});

test("workspace validation agrees across the API and Worker, without reserving ordinary non-UUID repos", () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  for (const [owner, kind] of [["pi-workspace", "folder"], ["pi-scratch", "scratch"]]) {
    const key = `${owner}/${id}`;
    for (const [fields, valid] of [[{ repo: `${owner}/ordinary-repo`, manualBranch: true }, true],
      [{ repo: `${owner}/ordinary-repo` }, true], [{ repo: key, workspaceKind: kind }, true],
      [{ repo: key }, false], [{ repo: key.toUpperCase() }, false],
      [{ repo: key + "x", workspaceKind: kind }, false], [{ repo: key.toUpperCase(), workspaceKind: kind }, false],
      [{ repo: key + "\n", workspaceKind: kind }, false], [{ repo: key, workspaceKind: "unknown" }, false]]) {
      assert.equal(desktop.validWorkerWorkspaceStart(fields), valid);
      assert.equal(validWorkerWorkspaceStart(fields), valid);
    }
  }
});

test("both sides key projects the same way, case-insensitively", () => {
  const cases = ["Denis-Tang/pi-agent-desktop", "denis-tang/PI-Agent-Desktop", "a/b", "octo-cat/hello.world", "x/_y",
    "-a/b", "a-/b", "a/..", "a/.", "a/b.git", "a/b/c", "a", `${"a".repeat(40)}/b`, "a b/c", "", null, 3];
  for (const repo of cases) assert.deepEqual(desktop.projectKey(repo), worker.projectKey(repo), String(repo));
  assert.deepEqual(worker.projectKey("Denis-Tang/Pi-Agent-Desktop"), { owner: "denis-tang", name: "pi-agent-desktop" });
  assert.ok(desktop.sameProject("Denis-Tang/pi-agent-desktop", "denis-tang/PI-AGENT-DESKTOP"));
  assert.ok(!desktop.sameProject("a/b", "a/c"));
  assert.equal(worker.projectDir("/r", "Denis-Tang/Pi"), join("/r", "projects", "denis-tang", "pi"));
  assert.throws(() => worker.projectDir("/r", "../x"));
  // The lock survives deleting the project directory.
  const lock = worker.projectLockPath("/r", "Denis-Tang/Pi");
  assert.equal(lock, join("/r", "locks", "projects", "denis-tang", "pi.lock"));
  assert.ok(!lock.startsWith(worker.projectDir("/r", "Denis-Tang/Pi")));
});

test("setup scripts and repo install commands validate the same way", () => {
  const max = worker.MAX_SETUP_SCRIPT_BYTES;
  const cases = ["npm ci", "  ", "", "a\0b", "x".repeat(max), "x".repeat(max + 1), "é".repeat(max / 2), "é".repeat(max / 2 + 1), null, 5];
  for (const value of cases) assert.equal(desktop.validSetupScript(value), worker.validSetupScript(value), JSON.stringify(value)?.slice(0, 40));
  assert.equal(worker.repoInstallCommand('{"install":"npm ci","terminals":[{"name":"dev","command":"npm run dev"}]}'), "npm ci");
  for (const text of ["", "{", "[]", '{"install":""}', '{"install":7}', '{"terminals":[]}', JSON.stringify({ install: "x".repeat(max + 1) })]) {
    assert.equal(worker.repoInstallCommand(text), undefined, text.slice(0, 40));
  }
});

test("the persistent environment points every tool at the project and never sets credentials or HOME", () => {
  const env = worker.projectEnvironment("/p/environment");
  for (const [key, value] of Object.entries(env)) {
    assert.ok(value.startsWith("/p/environment") || value.startsWith(join("/p/environment")), `${key}=${value}`);
    assert.doesNotMatch(key, /TOKEN|KEY|SECRET|PASSWORD|AUTH|CREDENTIAL|^HOME$|^GH_|^GIT_|^SSH_/i);
  }
  // A project RUSTUP_HOME would hide an installed toolchain (review, 2026-12-18).
  assert.ok(!("RUSTUP_HOME" in env));
  assert.ok("COREPACK_HOME" in env);
  assert.deepEqual([...worker.PROJECT_ENVIRONMENT_KEYS], Object.keys(env));
  for (const dir of worker.projectPath("/p/environment")) assert.ok(dir.startsWith(join("/p/environment", "tools")), dir);
  // Installers that put executables somewhere must put them on PATH.
  const path = new Set(worker.projectPath("/p/environment"));
  for (const bin of [join(env.npm_config_prefix, "bin"), env.UV_TOOL_BIN_DIR, env.GOBIN, join(env.CARGO_HOME, "bin"), join(env.PYTHONUSERBASE, "bin"), env.PNPM_HOME]) {
    assert.ok(path.has(bin), `not on PATH: ${bin}`);
  }
});

test("project RPC validators", () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  assert.ok(worker.validProjectsRequest({ action: "projects" }));
  // The desktop transport adds routing fields; validators must tolerate them.
  assert.ok(worker.validProjectsRequest({ action: "projects", serverId: id }));
  assert.ok(worker.validFinishRequest({ action: "finish", id, serverId: id }));
  assert.ok(worker.validProjectSetRequest({ action: "projectSet", repo: "a/b", setup: "npm ci" }));
  assert.ok(worker.validProjectSetRequest({ action: "projectSet", repo: "a/b", setup: null }));
  assert.ok(!worker.validProjectSetRequest({ action: "projectSet", repo: "a/b", setup: "" }));
  assert.ok(worker.validClearCacheRequest({ action: "clearCache", repo: "a/b" }));
  assert.ok(worker.validDeleteProjectRequest({ action: "deleteProject", repo: "a/b", confirm: "a/b" }));
  assert.ok(!worker.validDeleteProjectRequest({ action: "deleteProject", repo: "a/b", confirm: "A/B" }));
  assert.ok(!worker.validDeleteProjectRequest({ action: "deleteProject", repo: "a/b" }));
  assert.ok(worker.validFinishRequest({ action: "finish", id }));
  assert.ok(worker.validFinishRequest({ action: "finish", id, force: true }));
  assert.ok(!worker.validFinishRequest({ action: "finish", id, force: false }));
  assert.ok(!worker.validFinishRequest({ action: "finish", id: "x" }));
});

test("project request validators match the Worker including extra routing fields", () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const repo = "a/b";
  for (const [action, cases] of Object.entries({
    projects: [{}],
    projectSet: [
      { repo, setup: null }, { repo, setup: "npm ci" }, { repo, setup: "" }, { repo }, { repo: "../b", setup: null },
      { repo: `pi-workspace/${id}`, setup: "npm ci" }, { repo: `pi-scratch/${id}`, setup: null },
    ],
    clearCache: [{ repo }, { repo: "a/.." }, { repo: `pi-workspace/${id}` }, { repo: `pi-scratch/${id}` }],
    deleteProject: [
      { repo, confirm: repo }, { repo }, { repo, confirm: "A/b" },
      { repo: `pi-workspace/${id}`, confirm: `pi-workspace/${id}` },
    ],
    finish: [{ id }, { id, force: true }, { id, force: false }, { id: id.toUpperCase() }],
  })) {
    const key = "valid" + action[0].toUpperCase() + action.slice(1) + "Request";
    for (const req of [null, [], {}, { action: "other", id, repo }, ...cases.map(fields => ({ action, serverId: id, ...fields }))]) {
      assert.equal(desktop[key](req), worker[key](req), key);
    }
  }
  assert.equal(worker.validProjectSetRequest({ action: "projectSet", repo: `pi-workspace/${id}`, setup: "npm ci" }), false);
  assert.equal(worker.validClearCacheRequest({ action: "clearCache", repo: `pi-scratch/${id}` }), false);
  assert.equal(worker.validDeleteProjectRequest({ action: "deleteProject", repo: `pi-workspace/${id}`, confirm: `pi-workspace/${id}` }), false);
});
