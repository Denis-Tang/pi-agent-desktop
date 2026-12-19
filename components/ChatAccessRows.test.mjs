import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { ChatAccessRows } = await jiti.import("./ChatAccessRows.tsx");
const { ChatConfirmDialog } = await jiti.import("./ChatConfirmDialog.tsx");

const render = (element) => renderToStaticMarkup(React.createElement(I18nProvider, null, element));
test("the menu offers folder reveal and describes full access without a permission switch", () => {
  const folder = { id: "session", cwd: "/home/me/.pi/agent/chats/20261022-101500-ab12cd34" };
  const html = render(React.createElement(ChatAccessRows, { folder }));
  assert.match(html, />Chat</);
  assert.match(html, /Can run commands and read or change files/);
  assert.match(html, /Show chat folder/);
  assert.ok(html.includes(folder.cwd));
  assert.doesNotMatch(html, /menuitemcheckbox|aria-checked|Let this chat/);
});

test("new chats describe full access before creation and legacy chats keep the no-shell description", () => {
  const legacy = render(React.createElement(ChatAccessRows, { folder: null }));
  assert.match(legacy, /Older chat without its own folder\. No shell/);
  const fresh = render(React.createElement(ChatAccessRows));
  assert.match(fresh, /Can run commands/);
  for (const html of [legacy, fresh]) assert.doesNotMatch(html, /Show chat folder|menuitemcheckbox/);
});

test("the confirm dialog offers its checkbox, a danger button and the error", () => {
  const html = render(React.createElement(ChatConfirmDialog, {
    title: "Delete this chat?",
    body: "The conversation is removed for good.",
    checkboxLabel: "Also move the chat's folder to the Trash",
    checkboxDefault: true,
    confirmLabel: "Delete",
    cancelLabel: "Cancel",
    danger: true,
    error: "boom",
    onCancel() {},
    onConfirm() {},
  }));
  assert.match(html, /role="dialog"/);
  assert.match(html, /Delete this chat\?/);
  assert.match(html, /type="checkbox"[^>]*checked/);
  assert.match(html, /is-primary is-danger/);
  assert.match(html, /role="alert"[^>]*>boom/);
});
