import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

// Local-only actions are decided by isLocalRequest(), never by the Host header alone:
// a request Tailscale Serve forwarded must not count as this computer.
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("changing remote access is local-only", () => {
  const source = read("app/api/_remote-access/route.ts");
  assert.match(source, /export async function PUT[\s\S]*?if \(!isLocalRequest\(req\)\)/);
  assert.match(source, /local: isLocalRequest\(req\)/);
  assert.doesNotMatch(source, /isLoopbackHost/);
});

test("there is no chat permission API or network gate on standalone agents", () => {
  assert.equal(existsSync(new URL("../app/api/sessions/[id]/chat-access/route.ts", import.meta.url)), false);
  const source = read("lib/rpc-manager.ts");
  assert.doesNotMatch(source, /setRpcChatUnlock|readChatUnlocked|chat_unlock/);
  assert.match(source, /const chatFilesEnabled = legacyChat && !isNetworkExposedServer\(\)/);
});
