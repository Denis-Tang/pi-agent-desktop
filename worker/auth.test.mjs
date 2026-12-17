import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { auth } from "./auth.mjs";

const run = promisify(execFile);
const moduleUrl = new URL("./auth.mjs", import.meta.url).href;
const entry = `const { auth } = await import(${JSON.stringify(moduleUrl)});
  const [root, request] = process.argv.slice(1);
  try { console.log(JSON.stringify(await auth(root, JSON.parse(request)))); }
  catch (error) { console.log(JSON.stringify({ error: error.message })); }`;

// Run the real SDK through its loopback/manual OAuth path, but intercept every
// network request in both the short-lived caller and its detached descendant.
const networkMock = `import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
globalThis.fetch = async (url, options) => {
  assert.equal(String(url), 'https://auth.openai.com/api/accounts/oauth/token');
  const params = options.body;
  assert.equal(options.method, 'POST');
  assert.equal(params.get('grant_type'), 'authorization_code');
  assert.equal(params.get('redirect_uri'), 'http://127.0.0.1:1455/auth/callback');
  assert.equal(params.get('client_id'), 'mock-client');
  assert.equal(params.get('resource'), 'https://api.openai.com/v1');
  if (params.get('code') === 'failing-code') return new Response('mock-sensitive-provider-error', { status: 400 });
  assert.equal(params.get('code'), createHash('sha256').update(params.get('code_verifier')).digest('base64url'));
  return Response.json({ access_token: 'mock-access', refresh_token: 'mock-refresh', id_token: 'mock-id',
    scope: 'openid chatgpt.tokens.use.direct', expires_in: 3600 });
};`;
const preload = `--import=data:text/javascript;base64,${Buffer.from(networkMock).toString("base64")}`;

async function invoke(root, request) {
  const { stdout, stderr } = await run(process.execPath, ["--input-type=module", "--eval", entry, root, JSON.stringify(request)], {
    timeout: 18_000,
    env: { ...process.env, NODE_OPTIONS: preload, PI_CODING_AGENT_DIR: join(root, "unrelated-agent"), OPENAI_API_KEY: "mock-env-key" },
  });
  assert.equal(stderr, "");
  const output = JSON.parse(stdout);
  assert.doesNotMatch(stdout, /mock-access|mock-refresh|mock-sensitive-provider-error/);
  return output;
}

async function folder(t) {
  const path = await mkdtemp(join(tmpdir(), "pi-worker-auth-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function callback(login, code) {
  const authUrl = new URL(login.url);
  const url = new URL(authUrl.searchParams.get("redirect_uri"));
  url.search = new URLSearchParams({
    code: code ?? authUrl.searchParams.get("code_challenge"),
    state: authUrl.searchParams.get("state"), client_id: "mock-client",
  });
  return url;
}

const status = { action: "authStatus" };
const start = { action: "authStart" };

test("OAuth persists across separate RPC processes, reuses a pending attempt, and keeps the Worker host ID stable", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-worker-auth-"));
  let pending;
  const finish = (attempt, code) => invoke(root, { action: "authFinish", loginId: attempt.loginId, code: code.href });
  t.after(async () => {
    // A failed assertion should not leave the helper listening.
    if (pending?.url) await finish(pending, callback(pending, "failing-code")).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  assert.deepEqual(await invoke(root, status), { authorized: false, models: [] });
  const login = pending = await invoke(root, start);
  const url = new URL(login.url);
  assert.equal(url.origin, "https://auth.openai.com");
  assert.equal(url.pathname, "/api/accounts/authorize");
  assert.equal(url.searchParams.get("client_id"), "dynamic_agent_client");
  const host = url.searchParams.get("ext_agent_host_id");
  assert.match(host, /^urn:uuid:[a-f0-9-]{36}$/);
  assert.deepEqual(await invoke(root, start), login);
  assert.deepEqual(await invoke(root, status), { authorized: false, models: [] });
  const hostId = await readFile(join(root, "agent", "worker-host-id"), "utf8");
  assert.equal(host, `urn:uuid:${hostId}`);

  const valid = callback(login);
  const badState = new URL(valid);
  badState.searchParams.set("state", "not-this-login");
  assert.match((await finish(login, badState)).error, /full callback URL/);
  assert.match((await finish({ loginId: randomUUID() }, valid)).error, /expired/);
  assert.match((await invoke(root, { action: "authFinish", loginId: login.loginId, code: "code-only" })).error, /full callback URL/);

  const result = await finish(login, valid);
  pending = undefined;
  assert.equal(result.authorized, true);
  assert.ok(result.models.length > 0);
  assert.ok(result.models.every(model => model.startsWith("openai/")));
  assert.equal(new Set(result.models).size, result.models.length);
  assert.deepEqual(await invoke(root, status), result);
  assert.match((await finish(login, valid)).error, /expired/);
  const path = join(root, "agent", "auth.json");
  const stored = await readFile(path, "utf8");
  assert.match(stored, /mock-refresh/);
  assert.deepEqual(Object.keys(JSON.parse(stored)), ["openai"]);
  if (process.platform !== "win32") assert.equal((await lstat(path)).mode & 0o777, 0o600);
  await assert.rejects(lstat(join(root, "unrelated-agent")), { code: "ENOENT" });

  const retry = pending = await invoke(root, start);
  assert.notEqual(retry.loginId, login.loginId);
  assert.equal(new URL(retry.url).searchParams.get("ext_agent_host_id"), host);
  assert.notEqual(new URL(retry.url).searchParams.get("state"), url.searchParams.get("state"));
  assert.match((await finish(retry, callback(retry, "failing-code"))).error, /authorization failed/);
  pending = undefined;
  assert.equal(await readFile(path, "utf8"), stored);
});

test("status ignores non-ChatGPT credentials and rejects an agent-directory link", async t => {
  const root = await folder(t);
  const dir = join(root, "agent");
  await mkdir(dir);
  await writeFile(join(dir, "auth.json"), JSON.stringify({
    openai: { type: "api_key", key: "mock-api-key" },
    "openai-codex": { type: "oauth", refresh: "mock-codex-refresh", access: "mock-codex-access", expires: Date.now() + 1000 },
  }));
  assert.deepEqual(await invoke(root, status), { authorized: false, models: [] });
  const linked = join(root, "linked-worker");
  await mkdir(linked);
  await symlink(dir, join(linked, "agent"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(auth(linked, status), /Invalid Worker agent directory/);
});

test("stale or malformed login IDs cannot complete or access another file", async t => {
  const root = await folder(t);
  const dir = join(root, "agent");
  await mkdir(dir);
  const loginId = randomUUID();
  await writeFile(join(dir, "worker-login-id"), loginId);
  const code = "http://127.0.0.1:1455/auth/callback?code=sample&state=sample&client_id=sample";
  for (const id of [loginId, "../auth.json", `${loginId}\n`, "", null]) {
    await assert.rejects(auth(root, { action: "authFinish", loginId: id, code }), /expired/);
  }
  assert.deepEqual(await auth(root, status), { authorized: false, models: [] });
});
