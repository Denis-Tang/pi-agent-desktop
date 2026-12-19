import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("a historical tool refusal cannot prompt for permission or resend a message", () => {
  for (const path of ["../components/ChatWindow.tsx", "../components/ChatInput.tsx", "../hooks/useAgentSession.ts", "./chat-workspace-policy.ts"]) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.doesNotMatch(source, /ChatShellPrompt|lastTurnHitChatShellBlock|CHAT_SHELL_BLOCK_MARKER|setUnlocked|handleChatAccessRebuilt|chat-access/);
  }
});
