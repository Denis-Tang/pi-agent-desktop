import assert from "node:assert/strict";
import test from "node:test";
import { registerDesktopDebugState } from "./desktop-debug-state.ts";

function element(selector, visible = true) {
  return {
    textContent: "private chat text",
    value: "private input",
    ariaLabel: "private document name",
    matches: (query) => query.split(/, */).includes(selector),
    closest: () => null,
    checkVisibility: () => visible,
    getBoundingClientRect: () => ({ width: 30, height: 10, left: 0, top: 0, right: 30, bottom: 10 }),
  };
}

test("the actual debug function exports only UI facts, never form values or dynamic labels", () => {
  const elements = [
    element(".settings-dialog-backdrop"), element(".app-select-menu"),
    element(".notice-shelf-item.is-warning"), element(".notice-shelf-item.is-error", false),
    element("textarea"), element(".message-body"),
  ];
  const target = {
    innerWidth: 980, innerHeight: 700,
    document: { querySelectorAll: (query) => elements.filter((node) => node.matches(query)) },
  };
  const unregister = registerDesktopDebugState(target, {
    language: "zh-CN", theme: "dark", view: "settings", sessionId: "example",
    sessionType: "chat", sidebarOpen: true, rightPanelOpen: false, topPanel: null,
    messages: [{ text: "private chat text" }], input: "private input",
    file: "private file", form: { value: "private form" },
  });
  const snapshot = target.__piDebugState();
  assert.deepEqual(snapshot, {
    language: "zh-CN", theme: "dark", view: "settings", sessionId: "example",
    sessionType: "chat", overlays: ["SettingsPanel", "AppSelect"], banners: ["warning"],
    sidebarOpen: true, rightPanelOpen: false, viewport: { width: 980, height: 700 },
  });
  assert.doesNotMatch(JSON.stringify(snapshot), /private/);
  elements.length = 0;
  target.innerWidth = 1040;
  assert.deepEqual(target.__piDebugState().overlays, []);
  assert.equal(target.__piDebugState().viewport.width, 1040);
  unregister();
  assert.equal(target.__piDebugState, undefined);
});
