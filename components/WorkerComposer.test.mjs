import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createJiti } from "jiti";

const hook = readFileSync(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
test("Worker sessions never request local tools", () => {
  const load = hook.slice(hook.indexOf("const loadTools ="), hook.indexOf('type: "get_tools"'));
  assert.match(load, /if \(parseWorkerSessionId\(sid\)\) return null/);
});
test("a Worker conflict restores the draft and gives an informational notice", () => {
  const send = hook.slice(hook.indexOf("const handleSend ="), hook.indexOf("const executeBash ="));
  assert.match(send, /definitivelyRejected = .*workerConflict/);
  assert.match(send, /workerConflict.*type: "info"[\s\S]*restoreSubmission/);
});
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
test("Worker has a fixed model, text and images only, and stop stays enabled with a draft", async () => {
  const { createElement: h } = await jiti.import("react");
  const { renderToStaticMarkup } = await jiti.import("react-dom/server");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const { setDraft } = await jiti.import("@/lib/draft-store");
  const { WorkerComposer } = await jiti.import("./WorkerSessionBar");
  setDraft("fixture", { value: "next question", images: [] });
  const render = (running) => renderToStaticMarkup(h(I18nProvider, null, h(WorkerComposer, {
    sessionId: "fixture", model: "demo/fixed", running,
  })));
  const busy = render(true);
  assert.match(busy, /next question/);
  assert.match(busy, /demo\/fixed/);
  assert.match(busy, /data-action="stop"/);
  assert.doesNotMatch(busy, /disabled|data-action="send"|data-action="queue"/);
  const idle = render(false);
  assert.match(idle, /data-action="send"/);
  assert.doesNotMatch(idle, /combobox|listbox|ModelSelector|side chat|tool preset|attach files/i);
  assert.match(idle, /image\/png,image\/jpeg,image\/gif,image\/webp/);
});
