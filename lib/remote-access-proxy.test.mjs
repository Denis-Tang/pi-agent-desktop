import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";
import { NextRequest } from "next/server.js";

// A configured Tailscale login from an earlier edition must not grant access.
const agentDir = mkdtempSync(join(tmpdir(), "pi-remote-proxy-"));
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalPassword = process.env.PI_WEB_PASSWORD;
const originalHostname = process.env.PI_WEB_HOSTNAME;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_WEB_HOSTNAME = "127.0.0.1";
delete process.env.PI_WEB_PASSWORD;
mkdirSync(join(agentDir, "pi-web"), { recursive: true });
writeFileSync(join(agentDir, "pi-web", "settings.json"), JSON.stringify({
  version: 1,
  remoteAccess: { hostname: "mac.tail1234.ts.net", logins: ["me@example.com"] },
}));
after(() => {
  rmSync(agentDir, { recursive: true, force: true });
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  if (originalPassword === undefined) delete process.env.PI_WEB_PASSWORD;
  else process.env.PI_WEB_PASSWORD = originalPassword;
  if (originalHostname === undefined) delete process.env.PI_WEB_HOSTNAME;
  else process.env.PI_WEB_HOSTNAME = originalHostname;
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { proxy } = await jiti.import("../proxy.ts");

const passes = (response) => response.status === 200 && response.headers.get("x-middleware-next") === "1";
const request = (path, headers) => new NextRequest(`http://127.0.0.1:38471${path}`, { headers });
const TAILNET = { Host: "mac.tail1234.ts.net" };
const ME = { "Tailscale-User-Login": "me@example.com" };

test("even a previously allowed tailnet user cannot reach pages or APIs", () => {
  for (const path of ["/", "/login", "/api/agent/tasks"]) {
    assert.equal(proxy(request(path, { ...TAILNET, ...ME })).status, 403, path);
  }
});

test("the tailnet name without an allowed Tailscale user is refused", () => {
  assert.equal(proxy(request("/api/agent/tasks", TAILNET)).status, 403);
  assert.equal(proxy(request("/", TAILNET)).status, 403);
  assert.equal(proxy(request("/api/agent/tasks", { ...TAILNET, "Tailscale-User-Login": "guest@example.com" })).status, 403);
});

test("Funnel (public) traffic is refused whatever Host it carries", () => {
  for (const host of ["mac.tail1234.ts.net", "127.0.0.1:38471", "localhost"]) {
    const response = proxy(request("/api/agent/tasks", { Host: host, ...ME, "Tailscale-Funnel-Request": "?1" }));
    assert.equal(response.status, 403, host);
  }
});

test("a cross-site page on the phone cannot drive the API through the tailnet name", () => {
  const response = proxy(new NextRequest("http://127.0.0.1:38471/api/agent/x", {
    method: "POST",
    headers: { ...TAILNET, ...ME, Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
  }));
  assert.equal(response.status, 403);
});

test("local requests keep working", () => {
  assert.ok(passes(proxy(request("/api/agent/tasks", { Host: "localhost:38471" }))));
});

// Serve routes by TLS SNI and forwards the client's Host as is, and Next keeps the
// X-Forwarded-For that Serve set (the visitor's tailnet address). A loopback-bound
// server never sees another machine directly, so a non-loopback XFF means a proxy.
test("a tailnet device spoofing a loopback or IP Host through Serve is refused", () => {
  for (const host of ["127.0.0.1:38471", "localhost", "100.101.102.103", "[::1]:38471"]) {
    const response = proxy(request("/api/agent/tasks", { Host: host, "X-Forwarded-For": "100.64.0.7" }));
    assert.equal(response.status, 403, host);
  }
  // A tagged device: no identity header at all.
  assert.equal(proxy(request("/api/agent/tasks", { Host: "mac.tail1234.ts.net", "X-Forwarded-For": "fd7a:115c:a1e0::9" })).status, 403);
});

test("an allow-listed host or valid web password cannot enable remote access", () => {
  const previousHosts = process.env.PI_WEB_ALLOWED_HOSTS;
  process.env.PI_WEB_ALLOWED_HOSTS = "mac.tail1234.ts.net,pi.example.test";
  process.env.PI_WEB_PASSWORD = "test-password";
  const Authorization = `Basic ${Buffer.from("pi:test-password").toString("base64")}`;
  try {
    assert.ok(passes(proxy(request("/api/agent/tasks", { Host: "localhost:38471", Authorization }))));
    for (const headers of [
      { ...TAILNET, ...ME, Authorization },
      { Host: "pi.example.test", Authorization },
      { Host: "192.168.1.9", Authorization },
    ]) {
      assert.equal(proxy(request("/api/agent/tasks", headers)).status, 403, headers.Host);
    }
  } finally {
    if (previousHosts === undefined) delete process.env.PI_WEB_ALLOWED_HOSTS;
    else process.env.PI_WEB_ALLOWED_HOSTS = previousHosts;
    delete process.env.PI_WEB_PASSWORD;
  }
});

test("the stable proxy fails closed if launched in LAN mode", () => {
  process.env.PI_WEB_HOSTNAME = "0.0.0.0";
  try {
    assert.equal(proxy(request("/api/agent/tasks", { Host: "192.168.1.9" })).status, 403);
    assert.equal(proxy(request("/api/agent/tasks", { Host: "127.0.0.1:38471" })).status, 403);
  } finally {
    process.env.PI_WEB_HOSTNAME = "127.0.0.1";
  }
});

test("this computer's own requests still pass (Next sets XFF to the loopback socket)", () => {
  assert.ok(passes(proxy(request("/api/agent/tasks", { Host: "127.0.0.1:38471", "X-Forwarded-For": "127.0.0.1" }))));
  assert.ok(passes(proxy(request("/api/agent/tasks", { Host: "localhost:38471", "X-Forwarded-For": "::1" }))));
  assert.ok(passes(proxy(request("/", { Host: "127.0.0.1:38471" }))));
  assert.ok(passes(proxy(request("/api/desktop/identity", { Host: "127.0.0.1:38471" }))));
});

test("stable refuses feature API roots and children even from the desktop", () => {
  const headers = { Host: "127.0.0.1:38471" };
  for (const [method, path] of [
    ["GET", "/api/cloud"],
    ["POST", "/api/cloud/worker"],
    ["GET", "/api/cloud/deliveries/file?serverId=x"],
    ["GET", "/api/cloud/sessions/id"],
    ["GET", "/api/relay"],
    ["PUT", "/api/relay"],
    ["POST", "/api/relay/pairing"],
    ["POST", "/api/relay/pairing/id"],
    ["DELETE", "/api/relay/devices/id"],
    ["GET", "/api/remote-access"],
    ["PUT", "/api/remote-access"],
  ]) {
    const response = proxy(new NextRequest(`http://127.0.0.1:38471${path}`, { headers, method }));
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.equal(response.headers.has("x-middleware-next"), false);
  }
});
