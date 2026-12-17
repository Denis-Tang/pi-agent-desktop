import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const provider = "openai"; // SDK 1.10's openai-chatgpt flow, not openai-codex.
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const validId = (value) => typeof value === "string" && value.length === 36 && uuid.test(value);
const callbackOrigin = "http://127.0.0.1:1455";
const callbackPath = "/auth/callback";
const flowLifetimeMs = 5 * 60_000;
const finishTimeoutMs = 25_000;
const maxCodeLength = 16_384;
const expired = "Worker sign-in has expired or is no longer available. Start sign-in again.";
const invalidCallback = "Paste the full callback URL from this Worker sign-in.";
const startError = "Could not start Worker sign-in. Another sign-in on this server may be using port 1455.";
const finishError = "Worker authorization failed. Start sign-in again.";

async function statIfPresent(path) {
  return lstat(path).catch(error => {
    if (error?.code !== "ENOENT") throw error;
  });
}

// Only touch the dedicated worker store; don't follow links to another agent's auth files.
async function agentDir(root, create = false) {
  if (create) await mkdir(root, { recursive: true, mode: 0o700 });
  const rootStat = await statIfPresent(root);
  if (!rootStat) return;
  if (!rootStat.isDirectory()) throw new Error("Invalid Worker directory.");
  const dir = join(root, "agent");
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await statIfPresent(dir);
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error("Invalid Worker agent directory.");
  return dir;
}

async function fileExists(path) {
  const stat = await statIfPresent(path);
  if (stat && !stat.isFile()) throw new Error("Invalid Worker auth file.");
  return Boolean(stat);
}

async function deviceId(dir) {
  const path = join(dir, "worker-host-id");
  if (!await fileExists(path)) {
    // Publish a complete ID atomically, without replacing another start's ID.
    const id = randomUUID();
    const temp = join(dir, `.host-${id}`);
    await writeFile(temp, id, { mode: 0o600, flag: "wx" });
    try {
      await link(temp, path).catch(error => { if (error?.code !== "EEXIST") throw error; });
    } finally {
      await rm(temp, { force: true });
    }
  }
  if (!await fileExists(path)) throw new Error("Missing Worker host ID.");
  const id = await readFile(path, "utf8");
  if (!validId(id)) throw new Error("Invalid Worker host ID.");
  return id;
}

async function authStatus(dir) {
  if (!dir) return { authorized: false, models: [] };
  const path = join(dir, "auth.json");
  if (!await fileExists(path)) return { authorized: false, models: [] };
  const { readStoredCredential } = await import("@earendil-works/pi-coding-agent");
  const credential = readStoredCredential(provider, path);
  // An expired access token is still usable through SDK refresh; don't refresh on a probe.
  if (credential?.type !== "oauth"
    || ![credential.refresh, credential.access, credential.clientId].every(value => typeof value === "string" && value.length > 0)
    || !Array.isArray(credential.scopes) || !credential.scopes.includes("chatgpt.tokens.use.direct")
    || !Number.isFinite(credential.expires)) {
    return { authorized: false, models: [] };
  }
  const { openaiProvider } = await import("@earendil-works/pi-ai/providers/openai");
  return { authorized: true, models: openaiProvider().getModels().map(model => `${model.provider}/${model.id}`) };
}

const marker = (dir) => join(dir, "worker-login-id");
const socketPath = (dir, id) => process.platform === "win32"
  ? `\\\\.\\pipe\\pi-worker-oauth-${id}`
  : join(dir, `.oauth-${id}`);

async function pendingId(dir) {
  if (!await fileExists(marker(dir))) return;
  const id = await readFile(marker(dir), "utf8");
  if (validId(id)) return id;
}

function contact(dir, loginId, code) {
  return new Promise((res, rej) => {
    const req = request({ socketPath: socketPath(dir, loginId), method: code === undefined ? "GET" : "POST",
      headers: { "X-Worker-Login": loginId }, signal: AbortSignal.timeout(code === undefined ? 1_000 : finishTimeoutMs + 2_000),
    }, response => {
      response.setEncoding("utf8");
      let body = "";
      response.on("data", chunk => { body += chunk; });
      response.on("error", rej);
      response.on("end", () => {
        try { res(JSON.parse(body)); } catch (error) { rej(error); }
      });
    });
    req.on("error", rej);
    req.end(code);
  });
}

function launch(root) {
  // Close the startup IPC channel before returning from SSH; the helper's only
  // surviving endpoints are its private socket and the SDK loopback callback.
  return new Promise((res, rej) => {
    const child = fork(self, ["--worker-oauth", root], {
      detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [], windowsHide: true,
      env: { ...process.env, PI_OAUTH_CALLBACK_HOST: "127.0.0.1" },
    });
    const timer = setTimeout(() => {
      child.kill();
      cleanup();
      rej(new Error(startError));
    }, 15_000);
    function cleanup() {
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      child.unref();
    }
    const failed = () => { cleanup(); rej(new Error(startError)); };
    child.once("error", failed);
    child.once("exit", failed);
    child.once("message", result => {
      cleanup();
      if (result?.url && validId(result.loginId)) res(result);
      else rej(new Error(startError));
    });
  });
}

function parseCallback(code) {
  if (typeof code !== "string" || code.length > maxCodeLength) return;
  try {
    const url = new URL(code.trim());
    if (url.origin === callbackOrigin && url.pathname === callbackPath && !url.username && !url.password
      && url.searchParams.get("code") && url.searchParams.get("state") && url.searchParams.get("client_id")?.trim()) return url;
  } catch { /* Not a callback URL. */ }
}

export async function auth(root, req) {
  if (req?.action === "authStatus") return authStatus(await agentDir(root));
  if (req?.action === "authStart") {
    const dir = await agentDir(root, true);
    const loginId = await pendingId(dir);
    const pending = loginId && await contact(dir, loginId).catch(() => null);
    if (pending?.url) return pending;
    return launch(resolve(root));
  }
  if (req?.action === "authFinish") {
    if (!validId(req.loginId)) throw new Error(expired);
    if (!parseCallback(req.code)) throw new Error(invalidCallback);
    const dir = await agentDir(root);
    if (!dir || await pendingId(dir) !== req.loginId) throw new Error(expired);
    const result = await contact(dir, req.loginId, req.code.trim()).catch(() => { throw new Error(expired); });
    if (result.error) throw new Error(result.error);
    return result;
  }
  throw new Error("Unknown Worker auth action.");
}

async function readCallback(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxCodeLength) return;
    chunks.push(chunk);
  }
  return parseCallback(Buffer.concat(chunks).toString("utf8"));
}

async function runLogin(root) {
  const dir = await agentDir(root);
  const loginId = randomUUID();
  const authPath = join(dir, "auth.json");
  await fileExists(authPath);
  const id = await deviceId(dir);
  const { ModelRuntime, CredentialSynchronizationError } = await import("@earendil-works/pi-coding-agent");
  // Explicit file, no models.json, no extension discovery or catalog network access.
  const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), flowLifetimeMs);
  const { promise: ready, resolve: publish } = Promise.withResolvers();
  let url, submitCode, finishing = false;
  const login = runtime.login(provider, "oauth", {
    signal: controller.signal,
    notify(notification) { if (notification.type === "auth_url") url = notification.url; },
    prompt(prompt) {
      if (prompt.type !== "manual_code" || !url) throw new Error(startError);
      return new Promise((res, rej) => {
        prompt.signal.throwIfAborted();
        prompt.signal.addEventListener("abort", () => rej(new Error(expired)), { once: true });
        submitCode = res;
        publish({ url, loginId });
      });
    },
  }, { getDeviceId: () => id });
  // Never send the SDK credential or raw error (which can contain provider response bodies).
  const outcome = login.then(() => authStatus(dir), error => {
    if (error instanceof CredentialSynchronizationError) return authStatus(dir);
    return { error: finishError };
  }).catch(() => ({ error: finishError }));
  const server = createServer({ requestTimeout: 5_000 }, (req, res) => {
    const send = (data) => res.end(JSON.stringify(data));
    if (req.headers["x-worker-login"] !== loginId) return send({ error: expired });
    if (req.method === "GET") return send(finishing ? { error: expired } : { url, loginId });
    if (req.method !== "POST") return send({ error: expired });
    void (async () => {
      const callback = await readCallback(req);
      if (!callback || callback.searchParams.get("state") !== new URL(url).searchParams.get("state")) {
        return send({ error: invalidCallback });
      }
      if (finishing) return send({ error: expired });
      finishing = true;
      clearTimeout(timer);
      const finishTimer = setTimeout(() => controller.abort(), finishTimeoutMs);
      try {
        submitCode(callback.href);
        send(await outcome);
      } finally {
        clearTimeout(finishTimer);
      }
    })().catch(() => send({ error: finishError }));
  });
  try {
    const startup = await Promise.race([ready, outcome.then(() => { throw new Error(startError); })]);
    await new Promise((res, rej) => {
      server.once("error", rej);
      server.listen(socketPath(dir, loginId), res);
    });
    const temp = join(dir, `.login-${loginId}`);
    await writeFile(temp, loginId, { mode: 0o600, flag: "wx" });
    try { await rename(temp, marker(dir)); } finally { await rm(temp, { force: true }); }
    process.send(startup);
    await outcome;
  } finally {
    clearTimeout(timer);
    controller.abort();
    // Stop accepting new finishes, but let the accepted response flush.
    server.close();
    await outcome;
  }
}

if (process.send && process.argv[2] === "--worker-oauth" && resolve(process.argv[1]) === self) {
  await runLogin(process.argv[3]).catch(() => {
    if (process.connected) process.send({ error: startError });
  });
}
