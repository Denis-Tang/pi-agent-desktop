import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Script } from "node:vm";
import { createJiti } from "jiti";
import ts from "typescript";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { ChatInput, ModelErrorBanner, ModelScopeWarningBanner, canClearBuiltinCommandInput, canRestoreUserMessage, canRunBuiltinSlashCommandWhileStreaming, compressImageFile, cycleListIndex, filterModelOptions, getTopbarBoundary, getUpwardMenuMaxHeight, getUserMessageText, getUserMessageDraftImages, isExactSlashCommand, modelSupportsImageInput, replaceLinksWithMarkdown, shouldCompressImageFile, offersBuiltinSlashCommandWhileStreaming, submitsSlashCommandOnEnter} = await jiti.import("./ChatInput.tsx");

const { isBareMcpCommand } = await jiti.import("@/lib/mcp-command.ts");
const { choosePasteRoute } = await jiti.import("@/lib/paste-route.ts");
const { cloudPromptTextError, cloudSwarmSubmissionError, isCloudSwarmBoardCommand, isCloudSwarmPrompt } = await jiti.import("@/lib/cloud-prompt.ts");
const { MAX_ATTACHED_IMAGES, MAX_ATTACHED_IMAGE_BYTES } = await jiti.import("@/lib/image-attachments.ts");
const {
  CHAT_ATTACHMENT_MAX_FILES, CHAT_ATTACHMENT_MAX_FILE_BYTES, CHAT_ATTACHMENT_MAX_TOTAL_BYTES,
  checkChatAttachmentCapacity, composeMessageWithAttachedFiles, createPastedTextAttachment,
  localAttachmentByteSize, readChatTextAttachments,
} = await jiti.import("@/lib/chat-attachments.ts");
const { saveAttachedFilesToFolder } = await jiti.import("@/lib/chat-attachment-files.ts");
const { AttachedFileList } = await jiti.import("./AttachedFileList.tsx");
const { ModelSelector } = await jiti.import("./ModelSelector.tsx");
const { clearDraft, getDraft, mergeRestoredSubmissionDraft, mergeRestoredSubmissionText, rekeyDraft, setDraft } = await jiti.import("@/lib/draft-store");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

function renderWithI18n(element) {
  return renderToStaticMarkup(React.createElement(I18nProvider, null, element));
}

test("renders the upstream model error", () => {
  const html = renderWithI18n(
    React.createElement(ModelErrorBanner, {
      error: "Invalid models.json schema:\nproviders.custom.models.0.id must not be empty",
    }),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Model error/);
  assert.match(html, /providers\.custom\.models\.0\.id must not be empty/);
});

test("does not render an empty model error", () => {
  assert.equal(renderWithI18n(React.createElement(ModelErrorBanner, { error: null })), "");
});

test("renders enabledModels scope warnings with a dismiss control", () => {
  const html = renderWithI18n(
    React.createElement(ModelScopeWarningBanner, {
      warnings: [
        { code: "no-match", pattern: "ghost-gateway/*", message: "No models match pattern \"ghost-gateway/*\"" },
      ],
      onDismiss() {},
      dismissLabel: "Dismiss",
    }),
  );

  assert.match(html, /Model scope warning/);
  assert.match(html, /No models match pattern/);
  assert.match(html, /ghost-gateway/);
  assert.match(html, /aria-label="Dismiss"/);
  // No configure entry for plain no-match warnings.
  assert.doesNotMatch(html, /Configure providers/);
  assert.equal(renderWithI18n(React.createElement(ModelScopeWarningBanner, { warnings: [] })), "");
  assert.equal(renderWithI18n(React.createElement(ModelScopeWarningBanner)), "");
});

test("rewords unauthenticated-provider warnings and offers the configure entry (#48)", () => {
  const html = renderWithI18n(
    React.createElement(ModelScopeWarningBanner, {
      warnings: [
        {
          code: "unauthenticated-provider",
          pattern: "acme-gateway/claude-opus-4-8",
          unauthenticatedProviders: ["acme-gateway"],
          message: "No models match pattern \"acme-gateway/claude-opus-4-8\"",
        },
      ],
      onDismiss() {},
      dismissLabel: "Dismiss",
      onOpenModelsConfig() {},
    }),
  );

  assert.match(html, /has no usable credentials/);
  assert.match(html, /acme-gateway/);
  // The raw resolver message must not leak through for classified warnings.
  assert.doesNotMatch(html, /No models match pattern/);
  assert.match(html, /Configure providers/);
  assert.match(html, /aria-label="Dismiss"/);
});

test("preserves pasted HTML links as Markdown without changing plain text layout", () => {
  const link = (label, href, occurrence = 0) => ({ label, href, occurrence });

  assert.equal(
    replaceLinksWithMarkdown(
      "Jobs:\nEngineer\nEngineer\nDone",
      [link("Engineer", "https://example.com/1"), link("Engineer", "https://example.com/2", 1)],
    ),
    "Jobs:\n[Engineer](https://example.com/1)\n[Engineer](https://example.com/2)\nDone",
  );
  assert.equal(
    replaceLinksWithMarkdown("Read [this]", [link("[this]", "https://example.com/a_(b)")]),
    "Read [\\[this\\]](https://example.com/a_\\(b\\))",
  );
  assert.equal(
    replaceLinksWithMarkdown("Engineer and Engineer", [link("Engineer", "https://example.com/job", 1)]),
    "Engineer and [Engineer](https://example.com/job)",
  );
  assert.equal(replaceLinksWithMarkdown("plain text", [link("missing", "https://example.com")]), null);
});

test("send shortcuts prefer steer and preserve Alt follow-up, newlines, IME and completion", () => {
  const source = ts.createSourceFile("ChatInput.tsx", readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findHandler(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "handleKeyDown") {
      return node.initializer.arguments[0];
    }
    return ts.forEachChild(node, findHandler);
  }
  // Execute the component's actual callback without mounting the rest of the UI.
  const script = new Script(ts.transpileModule(findHandler(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);
  const cases = [
    ["Enter steers", {}, {}, "steer"],
    ["Alt+Enter follows up", { altKey: true }, {}, "followup"],
    ["idle Alt+Enter sends", { altKey: true }, { isStreaming: false }, "send"],
    ["Shift+Enter inserts a newline", { shiftKey: true }, {}, "native"],
    ["Alt+Shift+Enter keeps native behavior", { altKey: true, shiftKey: true }, {}, "native"],
    ["composition ref blocks sending", { altKey: true }, { isComposingRef: { current: true } }, "native"],
    ["native composition blocks sending", { altKey: true, nativeEvent: { isComposing: true } }, {}, "native"],
    ["IME keyCode blocks sending", { altKey: true, nativeEvent: { keyCode: 229 } }, {}, "native"],
    ["composition grace blocks sending", { altKey: true }, { lastCompositionEndAtRef: { current: 950 } }, "prevented"],
    ["mobile Alt+Enter keeps native behavior", { altKey: true }, { isMobile: true }, "native"],
    ["mobile composition grace cannot send", { altKey: true }, { isMobile: true, lastCompositionEndAtRef: { current: 950 } }, "native"],
    ["mobile Ctrl+Enter steers", { ctrlKey: true }, { isMobile: true }, "steer"],
    ["mobile Ctrl+Alt+Enter follows up", { altKey: true, ctrlKey: true }, { isMobile: true }, "followup"],
    ["mobile Cmd+Alt+Enter follows up", { altKey: true, metaKey: true }, { isMobile: true }, "followup"],
    ["mobile modified Enter respects composition grace", { altKey: true, ctrlKey: true }, { isMobile: true, lastCompositionEndAtRef: { current: 950 } }, "prevented"],
    ["Enter falls back to follow-up", {}, { onSteer: undefined }, "followup"],
    ["Alt+Enter falls back to steer", { altKey: true }, { onFollowUp: undefined }, "steer"],
    ["slash completion takes priority", { altKey: true }, { slashMenuOpen: true, slashQuery: "help" }, "slash"],
    ["available built-in commands take priority", { altKey: true }, { slashMenuOpen: true, slashQuery: "copy", value: "/copy", displayedSlashCommands: [{ name: "copy", source: "builtin", availableWhileStreaming: true }] }, "send"],
    ["pi's built-in /mcp submits at once, also while streaming", {}, { slashMenuOpen: true, slashQuery: "mcp", value: "/mcp", displayedSlashCommands: [{ name: "mcp", source: "extension", sourceInfo: { path: "builtin:mcp" } }] }, "send"],
    ["another extension's /mcp completes first", {}, { slashMenuOpen: true, slashQuery: "mcp", value: "/mcp", displayedSlashCommands: [{ name: "mcp", source: "extension", sourceInfo: { path: "/ext/mcp.ts" } }] }, "slash"],
    ["/swarm completes without submitting a bare command", {}, { isStreaming: false, slashMenuOpen: true, slashQuery: "swarm", value: "/swarm", displayedSlashCommands: [{ name: "swarm", source: "builtin", requiresArguments: true }] }, "slash"],
    ["file completion takes priority", { altKey: true }, { atMenuOpen: true, atQuery: {} }, "file"],
    ["history selection takes priority", { altKey: true }, { historyMenuOpen: true }, "history"],
    ["Ctrl+Enter mode: Enter inserts a newline", {}, { enterSendMode: "ctrlEnter", isStreaming: false }, "native"],
    ["Ctrl+Enter mode: Ctrl+Enter sends", { ctrlKey: true }, { enterSendMode: "ctrlEnter", isStreaming: false }, "send"],
    ["Ctrl+Enter mode: Cmd+Enter steers", { metaKey: true }, { enterSendMode: "ctrlEnter" }, "steer"],
    ["Ctrl+Enter mode: Alt+Ctrl+Enter follows up", { altKey: true, ctrlKey: true }, { enterSendMode: "ctrlEnter" }, "followup"],
    ["Ctrl+Enter mode: Alt+Enter does not send", { altKey: true }, { enterSendMode: "ctrlEnter" }, "native"],
    ["Ctrl+Enter mode: composition grace blocks the newline", {}, { enterSendMode: "ctrlEnter", lastCompositionEndAtRef: { current: 950 } }, "prevented"],
    ["Ctrl+Enter mode: Enter picks a file", {}, { enterSendMode: "ctrlEnter", atMenuOpen: true, atQuery: {} }, "file"],
    ["Ctrl+Enter mode: Enter picks from history", {}, { enterSendMode: "ctrlEnter", historyMenuOpen: true }, "history"],
    ["Ctrl+Enter mode: Enter completes an exact slash command instead of sending it", {}, { enterSendMode: "ctrlEnter", isStreaming: false, slashMenuOpen: true, slashQuery: "copy", value: "/copy", displayedSlashCommands: [{ name: "copy", source: "builtin" }] }, "slash"],
    ["Ctrl+Enter mode: Ctrl+Enter sends an exact slash command", { ctrlKey: true }, { enterSendMode: "ctrlEnter", isStreaming: false, slashMenuOpen: true, slashQuery: "copy", value: "/copy", displayedSlashCommands: [{ name: "copy", source: "builtin" }] }, "send"],
    ["mobile ignores Ctrl+Enter mode for plain Enter", {}, { enterSendMode: "ctrlEnter", isMobile: true }, "native"],
    // An extension's dialog hides the menus (#1678): Enter must not pick from one the user cannot see.
    ["an open extension dialog hides slash completion", {}, { isStreaming: false, extensionUiOpen: true, slashMenuOpen: true, slashQuery: "help" }, "send"],
    ["an open extension dialog hides file completion", {}, { isStreaming: false, extensionUiOpen: true, atMenuOpen: true, atQuery: {} }, "send"],
    ["an open extension dialog hides history selection", {}, { isStreaming: false, extensionUiOpen: true, historyMenuOpen: true }, "send"],
  ];
  for (const [name, keys, state, expected] of cases) {
    let action = "native";
    const dispatch = {
      isStreaming: true, onSteer() {}, onFollowUp() {},
      sendQueued(mode) { action = mode; }, handleSend() { action = "send"; },
      ...state,
    };
    const handler = script.runInNewContext({
      Date: { now: () => 1000 },
      COMPOSITION_END_ENTER_GRACE_MS: 100,
      isMobile: false, isStreaming: true, enterSendMode: "enter",
      isComposingRef: { current: false }, lastCompositionEndAtRef: { current: 0 },
      extensionUiOpen: false,
      historyMenuOpen: false, inputHistory: ["previous"], historyActiveIndex: 0,
      slashMenuOpen: false, slashQuery: null, displayedSlashCommands: [{}], slashActiveIndex: 0,
      atMenuOpen: false, atQuery: null, atMatches: [{}], atActiveIndex: 0,
      hashMenuOpen: false, hashQuery: null, hashMatches: [{}], hashActiveIndex: 0, setHashMenuOpen() {},
      ...dispatch, submitDraft: chatInputCallback("submitDraft", dispatch),
      applySlashCommand() { action = "slash"; },
      submitsSlashCommandOnEnter, value: "", setSlashMenuOpen() {},
      applyAtCompletion() { action = "file"; },
      applyHistoryInput() { action = "history"; },
      ...state,
    });
    handler({
      key: "Enter", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
      preventDefault() { action = "prevented"; },
      ...keys,
    });
    assert.equal(action, expected, name);
  }
});

test("file mention arrows wrap around the match list", () => {
  const source = ts.createSourceFile("ChatInput.tsx", readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findHandler(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "handleKeyDown") {
      return node.initializer.arguments[0];
    }
    return ts.forEachChild(node, findHandler);
  }
  const script = new Script(ts.transpileModule(findHandler(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);

  function move(key, atActiveIndex, length) {
    let next = null;
    const handler = script.runInNewContext({
      Date: { now: () => 1000 },
      COMPOSITION_END_ENTER_GRACE_MS: 100,
      isMobile: false, isStreaming: false, enterSendMode: "enter",
      isComposingRef: { current: false }, lastCompositionEndAtRef: { current: 0 },
      extensionUiOpen: false,
      historyMenuOpen: false, inputHistory: [], historyActiveIndex: 0,
      slashMenuOpen: false, slashQuery: null, displayedSlashCommands: [], slashActiveIndex: 0,
      atMenuOpen: true, atQuery: {}, atMatches: Array.from({ length }, () => ({})), atActiveIndex,
      hashMenuOpen: false, hashQuery: null, hashMatches: Array.from({ length }, () => ({})), hashActiveIndex: 0, setHashMenuOpen() {}, applyHashCompletion() {},
      onSteer() {}, onFollowUp() {},
      sendQueued() {}, handleSend() {},
      applySlashCommand() {},
      isExactSlashCommand() { return false; }, value: "@file",
      setSlashMenuOpen() {}, setAtMenuOpen() {},
      applyAtCompletion() {},
      applyHistoryInput() {},
      cycleListIndex,
      setAtActiveIndex(update) {
        next = typeof update === "function" ? update(atActiveIndex) : update;
      },
    });
    handler({
      key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
      nativeEvent: { isComposing: false, keyCode: 0 },
      preventDefault() {},
    });
    return next;
  }

  assert.equal(move("ArrowDown", 0, 3), 1);
  assert.equal(move("ArrowDown", 2, 3), 0);
  assert.equal(move("ArrowUp", 0, 3), 2);
  assert.equal(move("ArrowUp", 1, 3), 0);
  assert.equal(move("ArrowDown", 0, 1), 0);
  assert.equal(move("ArrowDown", 0, 0), 0);
});

test("cycleListIndex wraps in both directions", () => {
  assert.equal(cycleListIndex(0, 3, 1), 1);
  assert.equal(cycleListIndex(2, 3, 1), 0);
  assert.equal(cycleListIndex(0, 3, -1), 2);
  assert.equal(cycleListIndex(1, 3, -1), 0);
  assert.equal(cycleListIndex(0, 1, 1), 0);
  assert.equal(cycleListIndex(4, 0, 1), 0);
  assert.equal(cycleListIndex(-1, 4, 1), 0);
});

test("streaming with an empty draft has one circular Stop and no competing send controls", () => {
  const html = renderWithI18n(React.createElement(ChatInput, {
    onSend() {}, onAbort() {}, onSteer() {}, onFollowUp() {}, isStreaming: true,
  }));
  assert.match(html, /data-action="stop"/);
  assert.equal((html.match(/aria-label="Stop agent"/g) || []).length, 1);
  assert.doesNotMatch(html, /composer-queue-button|composer-stop-button|Alt\+Enter/);
});

test("renders the upstream model error", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModelErrorBanner, {
        error: "Invalid models.json schema:\nproviders.custom.models.0.id must not be empty",
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Model error/);
  assert.match(html, /providers\.custom\.models\.0\.id must not be empty/);
});

test("does not render an empty model error", () => {
  assert.equal(
    renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(ModelErrorBanner, { error: null })),
    ),
    "",
  );
});

test("renders enabledModels scope warnings", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModelScopeWarningBanner, {
        warnings: [
          { code: "no-match", pattern: "ghost-gateway/*", message: 'No models match pattern "ghost-gateway/*"' },
        ],
      }),
    ),
  );
  assert.match(html, /ghost-gateway/);
  assert.match(html, /Model scope warning/);
});

test("keeps the model selector visible when a model error leaves no options", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        modelError: "Invalid models.json schema",
        modelList: [],
        modelNames: {},
      }),
    ),
  );

  assert.match(html, />No models</);
  assert.match(html, /title="No available models"/);
});

test("renders the read-only tool preset as the active selection", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onToolPresetChange() {},
        isStreaming: false,
        toolPreset: "read-only",
      }),
    ),
  );

  // The chip shows the preset's display name, not its settings id.
  assert.match(html, /title="Change tool preset: Read-only"/);
  assert.match(html, />Read-only<\/span>/);
});

test("renders the empty tool preset as Chat only", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onToolPresetChange() {},
        isStreaming: false,
        toolPreset: "none",
      }),
    ),
  );

  assert.match(html, /title="Change tool preset: Chat only"/);
  assert.match(html, />Chat only<\/span>/);
});

test("renders the compact composer with the standard Send button and no session controls", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        isStreaming: false,
        compact: true,
      }),
    ),
  );

  assert.match(html, /<textarea/);
  assert.match(html, /class="native-primary-button"[^>]*aria-label="Send"/);
  assert.match(html, />Send<\/button>/);
  assert.equal((html.match(/<button\b/g) ?? []).length, 1);
  assert.doesNotMatch(html, /type="file"|Attach image|Change tool preset/);
});

test("shows and locks the optimistic model while a switch is pending", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        model: { provider: "deepseek", modelId: "deepseek-v4-flash" },
        modelList: [{ provider: "deepseek", id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" }],
        modelSwitching: true,
      }),
    ),
  );

  assert.match(html, /title="Switching model"/);
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /disabled=""/);
  assert.match(html, />DeepSeek V4 Flash</);
  assert.match(html, /data-mark="model" data-busy="true"/);
  assert.match(html, /class="atelier-rotor"/);
});

test("filters model options by name and id", () => {
  const options = [
    { provider: "ollama", modelId: "qwen3:latest", name: "Qwen 3" },
    { provider: "anthropic", modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { provider: "openai", modelId: "gpt-5.4", name: "GPT-5.4" },
  ];

  assert.deepEqual(filterModelOptions(options, "QWEN"), [options[0]]);
  assert.deepEqual(filterModelOptions(options, "claude-sonnet"), [options[1]]);
  assert.equal(filterModelOptions(options, "OpenAI").length, 0);
  assert.equal(filterModelOptions(options, "anthropic/claude").length, 0);
  assert.equal(filterModelOptions(options, "missing").length, 0);
  assert.equal(filterModelOptions(options, "  "), options);
});

test("renders the shared field model selector as a disabled gray control", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModelSelector, {
        options: [{ provider: "openai", modelId: "gpt-5.6-sol", name: "GPT-5.6 Sol" }],
        value: null,
        onChange() {},
        onClear() {},
        emptyLabel: "Parent default",
        ariaLabel: "Model override",
        disabled: true,
        variant: "field",
      }),
    ),
  );

  assert.match(html, /aria-label="Model override"/);
  assert.match(html, /disabled=""/);
  assert.match(html, /background:var\(--bg-panel\)/);
  assert.match(html, />Parent default</);
});

test("caps an upward menu to the visible space above its anchor", () => {
  assert.equal(getUpwardMenuMaxHeight(343, 36), 299);
  assert.equal(getUpwardMenuMaxHeight(40, 36), 0);
  // Composer sitting under a 36px top bar with only ~160px of air: a 400px
  // file list would paint through the bar and hide the leading matches.
  assert.equal(getUpwardMenuMaxHeight(200, 36), 156);
  assert.ok(getUpwardMenuMaxHeight(200, 36) < 400);
});

test("an upward menu never opens underneath the app topbar (#63)", () => {
  const originals = { document: globalThis.document };
  const rect = (left, right, top, bottom) => ({ left, right, top, bottom });
  const element = {
    getBoundingClientRect: () => rect(100, 900, 500, 600),
  };
  const topbar = (left, right, top, bottom) => ({
    clientTop: 0,
    getBoundingClientRect: () => rect(left, right, top, bottom),
  });
  globalThis.document = {
    querySelectorAll: () => [topbar(0, 1280, 0, 52)],
  };
  try {
    // Horizontal overlap + topbar above the anchor: the boundary is its bottom.
    assert.equal(getTopbarBoundary(element), 52);
    // Topbar beside the anchor (no horizontal overlap): no boundary.
    globalThis.document = {
      querySelectorAll: () => [topbar(0, 80, 0, 52)],
    };
    assert.equal(getTopbarBoundary(element), 0);
    // Topbar drawn below the anchor must not shrink the menu.
    globalThis.document = {
      querySelectorAll: () => [topbar(0, 1280, 700, 752)],
    };
    assert.equal(getTopbarBoundary(element), 0);
    // No topbar in the tree (tests / detached use): no boundary.
    globalThis.document = { querySelectorAll: () => [] };
    assert.equal(getTopbarBoundary(element), 0);
  } finally {
    globalThis.document = originals.document;
  }
});

test("file mention menu applies the measured upward height cap", () => {
  const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const start = source.indexOf("{atMenuOpen && atQuery !== null && !extensionUiOpen && (() => {");
  assert.notEqual(start, -1);
  const block = source.slice(start, start + 4000);
  assert.match(block, /ref=\{atMenuRef\}/);
  assert.match(block, /min\(48vh, 400px, \$\{atMenuMaxHeight\}px\)/);
  assert.match(block, /flexDirection: "column"/);
  assert.match(block, /minHeight: 0/);
  assert.equal(block.includes("maxHeight: \"min(48vh, 400px)\""), false);
});

test("file mention menu remeasures when its layout container shifts the anchor", () => {
  const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const start = source.indexOf("function subscribeUpwardMenuMaxHeight");
  assert.notEqual(start, -1);
  const block = source.slice(start, start + 1800);
  assert.match(block, /const layoutContainer = parent\?\.parentElement;/);
  assert.match(block, /anchorObserver\?\.observe\(layoutContainer\)/);
});

test("compresses large images while preserving small images and GIFs", async () => {
  assert.equal(shouldCompressImageFile({ size: 1024 * 1024, type: "image/png" }), false);
  assert.equal(shouldCompressImageFile({ size: 1024 * 1024 + 1, type: "image/png" }), true);
  assert.equal(shouldCompressImageFile({ size: 2 * 1024 * 1024, type: "image/gif" }), false);

  const originals = {
    FileReader: globalThis.FileReader,
    createImageBitmap: globalThis.createImageBitmap,
    document: globalThis.document,
  };
  let bitmapCalls = 0;
  let closed = false;
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ fillStyle: "", fillRect() {}, drawImage() {} }),
    toDataURL: () => "data:image/jpeg;base64,COMPRESSED",
  };

  globalThis.FileReader = class {
    readAsDataURL() {
      this.result = "data:image/png;base64,ORIGINAL";
      this.onload();
    }
  };
  globalThis.createImageBitmap = async () => {
    bitmapCalls += 1;
    return { width: 2048, height: 1024, close() { closed = true; } };
  };
  globalThis.document = { createElement: () => canvas };

  try {
    assert.deepEqual(await compressImageFile({ size: 1024, type: "image/png" }), {
      data: "ORIGINAL",
      mimeType: "image/png",
    });
    assert.deepEqual(await compressImageFile({ size: 2 * 1024 * 1024, type: "image/png" }), {
      data: "COMPRESSED",
      mimeType: "image/jpeg",
    });
    assert.equal(bitmapCalls, 1);
    assert.equal(canvas.width, 1024);
    assert.equal(canvas.height, 512);
    assert.equal(closed, true);
  } finally {
    globalThis.FileReader = originals.FileReader;
    globalThis.createImageBitmap = originals.createImageBitmap;
    globalThis.document = originals.document;
  }
});

test("recognizes exact slash commands for one-Enter submission", () => {
  const builtin = { name: "copy", description: "", source: "builtin" };
  assert.equal(isExactSlashCommand("/copy", builtin), true);
  assert.equal(isExactSlashCommand("  /copy  ", builtin), true);
  assert.equal(isExactSlashCommand("/co", builtin), false);
  assert.equal(isExactSlashCommand("/copy extra", builtin), false);
  assert.equal(isExactSlashCommand("/copy", { ...builtin, source: "extension" }), false);
});

test("clears a completed built-in only while its submitted input is unchanged", () => {
  assert.equal(canClearBuiltinCommandInput("/copy", 0, "/copy"), true);
  assert.equal(canClearBuiltinCommandInput("new follow-up", 0, "/copy"), false);
  assert.equal(canClearBuiltinCommandInput("/copy", 1, "/copy"), false);
});

test("locks built-in command submission until it settles", async () => {
  const sourceText = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const source = ts.createSourceFile("ChatInput.tsx", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findCallback(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "runBuiltinCommand") {
      return node.initializer.arguments[0];
    }
    return ts.forEachChild(node, findCallback);
  }
  const submissionGenerationRef = { current: 0 };
  let cleared = 0;
  const callback = new Script(ts.transpileModule(findCallback(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText).runInNewContext({
    attachedImages: [],
    attachedFilesRef: { current: [] }, composeMessageWithAttachedFiles,
    attachedImagesRef: { current: [] },
    builtinCommandPendingRef: { current: false },
    submissionGenerationRef,
    canClearBuiltinCommandInput,
    clearInput() { cleared += 1; },
    onBuiltinCommand: async () => new Promise((resolve) => { callback.resolve = resolve; }),
    setBuiltinCommandPending(value) { callback.pendingStates.push(value); },
    valueRef: { current: "/reload" },
  });
  callback.pendingStates = [];

  const first = callback("/reload");
  assert.deepEqual(callback.pendingStates, [true]);
  assert.equal(await callback("/reload"), true);
  assert.deepEqual(callback.pendingStates, [true]);
  callback.resolve({ handled: true });
  assert.equal(await first, true);
  assert.equal(cleared, 1);
  assert.deepEqual(callback.pendingStates, [true, false]);

  // Switching sessions while an async built-in is pending bumps the generation
  // and must not wipe the new session's draft even if its text matches.
  const second = callback("/reload");
  submissionGenerationRef.current += 1;
  callback.resolve({ handled: true });
  assert.equal(await second, true);
  assert.equal(cleared, 1);
  assert.match(sourceText, /<fieldset\s+disabled=\{builtinCommandPending \|\| remoteStart\?\.sending\}\s+aria-busy=\{builtinCommandPending \|\| remoteStart\?\.sending\}/);
});

test("keeps only read-only built-ins available while a run is active", () => {
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/copy"), true);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/session"), true);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/compact"), false);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/auto-compact"), false);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/reload"), false);
});

test("a bare /mcp reaches the built-in handler while a run is active", () => {
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/mcp"), true);
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/copy"), true);
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/compact"), false);
  // Subcommands act on the session's connections and are queued like any message.
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/mcp login docs"), false);
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/mcp:1"), false);
  // The built-in list itself is unchanged: /mcp is not one of the composer's built-ins.
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/mcp"), false);
});

test("Enter on pi's built-in /mcp submits it at once; other extension commands still complete first", () => {
  const builtinMcp = { name: "mcp", source: "extension", sourceInfo: { path: "builtin:mcp", source: "builtin", scope: "temporary", origin: "top-level" } };
  const otherMcp = { ...builtinMcp, sourceInfo: { ...builtinMcp.sourceInfo, path: "/ext/mcp.ts" } };
  const copy = { name: "copy", description: "", source: "builtin", availableWhileStreaming: true };
  const compact = { name: "compact", description: "", source: "builtin" };

  assert.equal(submitsSlashCommandOnEnter("/mcp", builtinMcp, false), true);
  assert.equal(submitsSlashCommandOnEnter("/mcp", builtinMcp, true), true);
  assert.equal(submitsSlashCommandOnEnter("/mc", builtinMcp, false), false);
  assert.equal(submitsSlashCommandOnEnter("/mcp", otherMcp, false), false);
  assert.equal(submitsSlashCommandOnEnter("/deploy", { ...otherMcp, name: "deploy" }, false), false);
  // The composer's built-ins keep their rule: typed in full, and while streaming only those allowed then.
  assert.equal(submitsSlashCommandOnEnter("/copy", copy, true), true);
  assert.equal(submitsSlashCommandOnEnter("/compact", compact, false), true);
  assert.equal(submitsSlashCommandOnEnter("/compact", compact, true), false);
  assert.equal(submitsSlashCommandOnEnter("/co", copy, false), false);

  const sourceText = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(sourceText, /if \(sendShortcut && submitsSlashCommandOnEnter\(value, selectedCommand, isStreaming\)\) \{/);
});

function chatInputCallback(name, context) {
  const sourceText = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const source = ts.createSourceFile("ChatInput.tsx", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findCallback(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) {
      return node.initializer.arguments[0].getText(source);
    }
    if (ts.isMethodDeclaration(node) && node.name.getText(source) === name) {
      const async = node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) ? "async " : "";
      return `${async}(${node.parameters.map(parameter => parameter.getText(source)).join(", ")}) => ${node.body.getText(source)}`;
    }
    return ts.forEachChild(node, findCallback);
  }
  return new Script(ts.transpileModule(findCallback(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText).runInNewContext({ remoteStart: undefined, remoteTask: false, cloudPromptTextError,
    choosePasteRoute, isTauriDesktop: () => false,
    cloudSwarmSubmissionError, isCloudSwarmBoardCommand, isCloudSwarmPrompt, openSwarmBoardFromInput: () => false,
    attachmentReadsRef: { current: new Set() }, ...context });
}

test("while a run streams, a bare /mcp opens Settings or is queued as before", async () => {
  const run = async (value, handled, { mode = "steer", images = [] } = {}) => {
    const calls = { builtin: [], prompts: [], cleared: 0 };
    const sendQueued = chatInputCallback("sendQueued", {
      value,
      attachedFilesRef: { current: [] }, composeMessageWithAttachedFiles,
      attachedImages: images,
      onAudioUnlock() {},
      clearInput() { calls.cleared += 1; },
      async submitResolvedMessage(message, images, submit) { submit(message, images.length ? images : undefined); calls.cleared += 1; },
      onBuiltinCommand: async () => ({ handled }),
      canRunBuiltinSlashCommandWhileStreaming,
      isBareMcpCommand,
      resolveSessionReferences: async (message) => message,
      sessionMentionTargetsRef: { current: new Map() },
      runBuiltinCommand: async (message) => { calls.builtin.push(message); return handled; },
      onPromptWithStreamingBehavior: (message, behavior, attached) => calls.prompts.push([message, behavior, attached?.length ?? 0]),
      onSteer() { throw new Error("slash messages are prompts"); },
      onFollowUp: (message, attached) => calls.prompts.push([message, "followUp", attached?.length ?? 0]),
    });
    sendQueued(mode);
    await new Promise((resolve) => setImmediate(resolve));
    return calls;
  };

  // Owned: Settings opened, nothing queued, the handler clears the input itself.
  assert.deepEqual(await run("/mcp", true), { builtin: ["/mcp"], prompts: [], cleared: 0 });
  // Another extension's /mcp: queued exactly as before.
  assert.deepEqual(await run("/mcp", false), { builtin: ["/mcp"], prompts: [["/mcp", "steer", 0]], cleared: 1 });
  assert.deepEqual(await run("/mcp", false, { mode: "followup" }), { builtin: ["/mcp"], prompts: [["/mcp", "followUp", 0]], cleared: 1 });
  // Subcommands and a /mcp with images never reach the handler.
  assert.deepEqual(await run("/mcp login docs", true), { builtin: [], prompts: [["/mcp login docs", "steer", 0]], cleared: 1 });
  assert.deepEqual(await run("/mcp", true, { images: [{}] }), { builtin: [], prompts: [["/mcp", "steer", 1]], cleared: 1 });
  // The composer's own built-ins are unchanged.
  assert.deepEqual(await run("/copy", true), { builtin: ["/copy"], prompts: [], cleared: 0 });
});

test("handleSend lets a handled /mcp through while streaming and sends an unowned one when idle", async () => {
  const run = async (value, { isStreaming, handled }) => {
    const calls = { builtin: [], sent: [] };
    const handleSend = chatInputCallback("handleSend", {
      value,
      attachedFilesRef: { current: [] }, composeMessageWithAttachedFiles,
      attachedImages: [],
      onAudioUnlock() {},
      isStreaming,
      workspaceUnavailable: null,
      offersBuiltinSlashCommandWhileStreaming,
      resolveSessionReferences: async (message) => message,
      sessionMentionTargetsRef: { current: new Map() },
      runBuiltinCommand: async (message) => { calls.builtin.push(message); return handled; },
      clearInput() {},
      async submitResolvedMessage(message, images, submit) { submit(message, images.length ? images : undefined); },
      onSend: (message) => calls.sent.push(message),
    });
    await handleSend();
    return calls;
  };
  assert.deepEqual(await run("/mcp", { isStreaming: true, handled: true }), { builtin: ["/mcp"], sent: [] });
  assert.deepEqual(await run("/mcp", { isStreaming: false, handled: true }), { builtin: ["/mcp"], sent: [] });
  assert.deepEqual(await run("/mcp", { isStreaming: false, handled: false }), { builtin: ["/mcp"], sent: ["/mcp"] });
  // Streaming without steer handlers keeps any other message in the composer, as before.
  assert.deepEqual(await run("/mcp login", { isStreaming: true, handled: false }), { builtin: [], sent: [] });
});

test("restores text and base64 images when editing a user message", () => {
  const message = {
    role: "user",
    content: [
      { type: "text", text: "Review this image @src/example.ts " },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
    ],
  };

  assert.equal(getUserMessageText(message), "Review this image @src/example.ts ");
  assert.deepEqual(getUserMessageDraftImages(message), [
    { data: "AQID", mimeType: "image/png" },
  ]);
});

test("restores legacy flat image entries when editing a user message", () => {
  const message = {
    role: "user",
    content: [
      { type: "image", data: "AQID", mimeType: "image/jpeg" },
    ],
  };

  assert.deepEqual(getUserMessageDraftImages(message), [
    { data: "AQID", mimeType: "image/jpeg" },
  ]);
});

test("does not restore a historical message over a pending image attachment", () => {
  assert.equal(canRestoreUserMessage("", 0, 0), true);
  assert.equal(canRestoreUserMessage("", 1, 0), false);
  assert.equal(canRestoreUserMessage("", 0, 1), false);
  assert.equal(canRestoreUserMessage("draft", 0, 0), false);
});

test("restores a cleared submission using the queued React state", () => {
  let value = "failed submission";
  const updates = [
    () => "",
    (current) => mergeRestoredSubmissionText("failed submission", current),
  ];

  for (const update of updates) value = update(value);

  assert.equal(value, "failed submission");
  assert.equal(
    mergeRestoredSubmissionText("failed submission", "new draft"),
    "failed submission\n\nnew draft",
  );
  assert.equal(
    mergeRestoredSubmissionText("failed submission", "failed submission"),
    "failed submission\n\nfailed submission",
  );
});

test("keeps a failed first submission recoverable across a composer remount", () => {
  const image = { data: "AQID", mimeType: "image/png" };
  const restored = mergeRestoredSubmissionDraft(
    "failed submission",
    [image],
    "",
    [],
  );

  assert.deepEqual(restored, {
    value: "failed submission",
    images: [image],
  });
  assert.deepEqual(
    mergeRestoredSubmissionDraft("failed submission", [image], "new draft", []),
    {
      value: "failed submission\n\nnew draft",
      images: [image],
    },
  );
});

test("preserves duplicate image attachments when restoring a submission", () => {
  const image = { data: "AQID", mimeType: "image/png" };
  const restored = mergeRestoredSubmissionDraft("", [image, image], "", [image]);

  assert.deepEqual(restored.images, [image, image, image]);
});

test("moves a provisional new-session draft to the real session key", () => {
  const provisionalKey = "new:/tmp/rekey-test";
  const sessionKey = "session-rekey-test";
  clearDraft(provisionalKey);
  clearDraft(sessionKey);
  setDraft(provisionalKey, { value: "queued while preflight ran", images: [] });

  assert.deepEqual(rekeyDraft(provisionalKey, sessionKey), {
    value: "queued while preflight ran",
    images: [],
  });
  assert.equal(getDraft(provisionalKey), null);
  assert.deepEqual(getDraft(sessionKey), {
    value: "queued while preflight ran",
    images: [],
  });

  clearDraft(sessionKey);
});

test("rekey keeps a synchronously restored draft when React state is still empty", () => {
  const provisionalKey = "new:/tmp/rekey-race";
  const sessionKey = "session-rekey-race";
  clearDraft(provisionalKey);
  clearDraft(sessionKey);
  setDraft(provisionalKey, { value: "restored before state flush", images: [] });

  assert.deepEqual(
    rekeyDraft(provisionalKey, sessionKey, { value: "", images: [] }),
    { value: "restored before state flush", images: [] },
  );
  assert.equal(getDraft(provisionalKey), null);
  assert.deepEqual(getDraft(sessionKey), {
    value: "restored before state flush",
    images: [],
  });

  clearDraft(sessionKey);
});

test("renders compact errors above the input as a wrapping alert", () => {
  const error = "Compaction failed: OpenAI API error (403): <html>request forbidden</html>";
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onCompact() {},
        isStreaming: false,
        compactError: error,
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Compaction failed: OpenAI API error/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
  assert.match(html, /white-space:pre-wrap/);
  assert.ok(html.indexOf('role="alert"') < html.indexOf("<textarea"));
});

test("modelSupportsImageInput warns only when modality info is known and lacks image", () => {
  const modelList = [
    { id: "text-only", name: "Text Only", provider: "ollama", input: ["text"] },
    { id: "vision", name: "Vision", provider: "anthropic", input: ["text", "image"] },
    { id: "unknown", name: "Unknown", provider: "custom", input: undefined },
  ];

  assert.equal(modelSupportsImageInput({ provider: "ollama", modelId: "text-only" }, modelList), false);
  assert.equal(modelSupportsImageInput({ provider: "anthropic", modelId: "vision" }, modelList), true);
  // Unknown modality info never blocks the user.
  assert.equal(modelSupportsImageInput({ provider: "custom", modelId: "unknown" }, modelList), true);
  // Model missing from the list is treated as unknown.
  assert.equal(modelSupportsImageInput({ provider: "x", modelId: "missing" }, modelList), true);
  assert.equal(modelSupportsImageInput(null, modelList), true);
  assert.equal(modelSupportsImageInput({ provider: "ollama", modelId: "text-only" }, undefined), true);
});

test("renders image warnings for known text-only defaults without an explicit model selection", () => {
  const draftKey = "new:/tmp/image-warning-default";
  const modelList = [
    { id: "text-only", name: "Text Only", provider: "custom", input: ["text"] },
    { id: "vision", name: "Vision", provider: "custom", input: ["text", "image"] },
    { id: "unknown", name: "Unknown", provider: "custom" },
  ];
  setDraft(draftKey, {
    value: "Describe this image",
    images: [{ data: "aW1hZ2U=", mimeType: "image/png" }],
  });

  try {
    for (const [modelId, warningExpected] of [["text-only", true], ["vision", false], ["unknown", false], [null, false]]) {
      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(ChatInput, {
            onSend() {},
            onAbort() {},
            isStreaming: false,
            isAutoModelSelection: true,
            model: modelId ? { provider: "custom", modelId } : null,
            modelList,
            draftKey,
          }),
        ),
      );

      assert.match(html, /<img/);
      assert.equal(html.includes("Images may not be sent"), warningExpected, `default model: ${modelId}`);
      if (warningExpected) {
        assert.match(html, /The selected model \(Text Only\) does not support image input/);
        assert.ok(html.indexOf('role="alert"') < html.indexOf("<textarea"));
      }
    }
  } finally {
    clearDraft(draftKey);
  }
});

test("handleSend sends exactly once and routes builtin commands through the pending guard", async () => {
  const source = ts.createSourceFile("ChatInput.tsx", readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findHandler(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "handleSend") {
      return node.initializer.arguments[0];
    }
    return ts.forEachChild(node, findHandler);
  }
  const script = new Script(ts.transpileModule(findHandler(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);

  function run({ value = "hello", attachedImages = [], builtinHandled = false, resolved = null, workspaceUnavailable = null }) {
    let sends = 0;
    let cleared = 0;
    let builtinCalls = 0;
    const handler = script.runInNewContext({
      remoteStart: undefined, remoteTask: false, attachmentReadsRef: { current: new Set() },
      value, attachedImages, isStreaming: false, workspaceUnavailable,
      attachedFilesRef: { current: [] }, composeMessageWithAttachedFiles,
      onAudioUnlock() {},
      runBuiltinCommand: async () => {
        builtinCalls += 1;
        return builtinHandled;
      },
      resolveSessionReferences: async (msg) => resolved ?? msg,
      sessionMentionTargetsRef: { current: [] },
      onSend(message, images) { sends += 1; handler.sent = { message, images }; },
      clearInput() { cleared += 1; },
      async submitResolvedMessage(message, images, submit) { submit(resolved ?? message, images.length ? images : undefined); cleared += 1; },
    });
    return handler().then(() => ({ sends, cleared, builtinCalls, sent: handler.sent }));
  }

  // Plain message: one send of the resolved text, one clear, no double-send.
  const plain = await run({ value: "  hello " });
  assert.equal(plain.sends, 1);
  assert.equal(plain.sent.message, "hello");
  assert.equal(plain.cleared, 1);

  // Session mentions resolve before sending; the raw text is never sent.
  const mentioned = await run({ value: "see #abc123", resolved: "see /path/to/abc123.jsonl" });
  assert.equal(mentioned.sends, 1);
  assert.equal(mentioned.sent.message, "see /path/to/abc123.jsonl");

  // Handled builtin command stops before onSend; unhandled falls through.
  const builtin = await run({ value: "/compact", builtinHandled: true });
  assert.equal(builtin.builtinCalls, 1);
  assert.equal(builtin.sends, 0);
  assert.equal(builtin.cleared, 0);
  const passthrough = await run({ value: "/unknown", builtinHandled: false });
  assert.equal(passthrough.sends, 1);

  // A deleted workspace blocks the prompt and keeps the draft; local commands still run.
  const gone = { cwd: "/gone", availability: "missing" };
  const blocked = await run({ value: "hello", workspaceUnavailable: gone });
  assert.equal(blocked.sends, 0);
  assert.equal(blocked.cleared, 0);
  const local = await run({ value: "/copy", builtinHandled: true, workspaceUnavailable: gone });
  assert.equal(local.builtinCalls, 1);
});

test("a missing workspace replaces the model error and disables Send", () => {
  const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(source, /workspaceUnavailable\s*\?\s*<WorkspaceUnavailableBanner[\s\S]*?:\s*<ModelErrorBanner error=\{modelError\} \/>/);
  assert.match(source, /const canSend = canQueueStreamingMessage && !workspaceUnavailable\b/);
  assert.match(source, /disabled=\{!showStop && \(!canSend/);
});

test("chat composer offers shell mode only outside legacy chats and keeps project mentions off", () => {
  const html = renderWithI18n(
    React.createElement(ChatInput, {
      onSend() {},
      onAbort() {},
      isStreaming: false,
      chatOnly: true,
      cwd: "/repo",
      toolPreset: "none",
      onThinkingLevelChange() {},
    }),
  );

  assert.match(html, /accept="image\/\*"/);
  assert.match(html, /aria-label="Attach image"/);
  assert.match(html, /Chat · \/ commands · images &amp; text files/);
  assert.doesNotMatch(html, /@ files/);
  assert.doesNotMatch(html, /# sessions/);
  assert.match(html, /Can run commands and read or change files/);

  const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(source, /const bashMode = !remoteTask && !remoteStart && !legacyChat && attachedImages\.length === 0 && attachedFiles\.length === 0/);
  assert.match(source, /if \(chatOnly \|\| remoteTask \|\| !cwd\) \{\s*setAtQuery\(null\)/);
  assert.match(source, /useSessionMentionPalette\(\{ cwd: chatOnly \|\| remoteTask \? null : cwd/);
  assert.match(source, /const legacyChat = chatOnly && chatFolder === null/);
  assert.match(source, /\{chatOnly && \([\s\S]*?<ChatAccessRows folder=\{chatFolder\}/);
  const rows = readFileSync(new URL("./ChatAccessRows.tsx", import.meta.url), "utf8");
  assert.match(rows, /revealItemInDirNative\(folder\.cwd\)/);
  assert.match(rows, /fetch\("\/api\/chat-folder\/reveal"[\s\S]*?sessionId: folder\.id/);
});

test("only the chat composer offers saving a default model or reasoning level", () => {
  const chatInputSource = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const agentsConfigSource = readFileSync(new URL("./AgentsConfig.tsx", import.meta.url), "utf8");
  assert.match(chatInputSource, /<ModelSelector[\s\S]*?defaultValue=\{defaultModel\}[\s\S]*?onSetDefault=\{onSetDefaultModel\}/);
  // "auto" means "use the default", so it never gets a star of its own.
  assert.match(chatInputSource, /star=\{onSetDefaultThinkingLevel && lvl !== "auto"/);
  // A subagent profile's model is not the default for new chats.
  assert.doesNotMatch(agentsConfigSource, /onSetDefault/);
});

test("selector rows expose a plain default star separate from the selected option", async () => {
  const { SelectorRow } = await jiti.import("./SelectorRow.tsx");
  const star = (isDefault) => ({ isDefault, saveLabel: "Save as default", defaultLabel: "Default", onSave: () => {} });
  const row = (props) => renderToStaticMarkup(React.createElement(SelectorRow, {
    active: false,
    onSelect: () => {},
    ...props,
  }, "Alpha"));

  const savable = row({ star: star(false) });
  assert.match(savable, /role="option"/);
  assert.match(savable, /aria-label="Save as default"/);
  // The unfilled star stays available to pointer, keyboard and touch input.
  assert.match(savable, /class="app-default-star"/);
  assert.doesNotMatch(savable, /opacity:0|tabindex="-1"|box-shadow/);
  assert.match(savable, /padding:7px 36px 7px 12px/);
  assert.doesNotMatch(savable, /aria-label="Default"/);

  // The default row shows a static marker in the same spot and no button.
  const saved = row({ star: star(true) });
  assert.match(saved, /role="img" aria-label="Default"/);
  assert.match(saved, /fill="currentColor"/);
  assert.doesNotMatch(saved, /Save as default/);

  const plain = row({});
  assert.doesNotMatch(plain, /Save as default|aria-label="Default"/);
  assert.match(plain, /padding:7px 12px/);
  // Rows without a star still line up with starred ones in the same menu.
  assert.match(row({ gutter: true }), /padding:7px 36px 7px 12px/);

  const active = row({ active: true });
  assert.match(active, /aria-selected="true"/);
  assert.match(active, /data-selected="true"/);
  assert.doesNotMatch(active, /polyline/);
  assert.doesNotMatch(active, /border-left/);
});


test("reference submission is single-flight and preserves newer drafts", async () => {
  function fixture() {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const images = [];
    const files = [{ id: "old", name: "old.txt", size: 3, text: "old" }];
    const state = {
      remoteTask: false,
      draftKey: "a", draftKeyRef: { current: "a" },
      submissionPendingRef: { current: false }, submissionGenerationRef: { current: 0 },
      attachmentClearVersionRef: { current: 0 }, valueRef: { current: "original" },
      attachedImagesRef: { current: images }, attachedFilesRef: { current: files },
      sessionMentionTargetsRef: { current: new Map([["target", "original-id"]]) },
      composeMessageWithAttachedFiles: (text, attachments) => `${text}:${attachments[0]?.text ?? ""}`,
      async resolveSessionReferences(text, targets) { await pending; return `${text}:${targets.get("target")}`; },
      clearInput() { state.clears += 1; }, clears: 0,
    };
    const submit = chatInputCallback("submitResolvedMessage", state);
    const sent = [];
    return { state, images, release, sent, run: () => submit("original", images, text => sent.push(text)) };
  }
  const concurrent = fixture();
  const first = concurrent.run();
  await concurrent.run();
  concurrent.release(); await first;
  assert.deepEqual(concurrent.sent, ["original:original-id:old"]);
  assert.equal(concurrent.state.clears, 1);
  assert.equal(concurrent.state.submissionPendingRef.current, false);

  for (const change of [
    state => { state.valueRef.current = "new text"; },
    state => { state.attachedImagesRef.current = [{}]; },
    state => { state.attachedFilesRef.current = [{ text: "new file" }]; },
  ]) {
    const f = fixture(); const work = f.run(); change(f.state);
    f.state.sessionMentionTargetsRef.current.set("target", "new-id");
    f.release(); await work;
    assert.deepEqual(f.sent, ["original:original-id:old"], "submission keeps its attachment/reference snapshot");
    assert.equal(f.state.clears, 0, "new input survives completion");
  }
  for (const invalidate of [
    state => { state.draftKeyRef.current = "b"; },
    state => { state.submissionGenerationRef.current += 1; state.submissionPendingRef.current = false; },
    state => { state.attachmentClearVersionRef.current += 1; },
  ]) {
    const f = fixture(); const work = f.run(); invalidate(f.state); f.release(); await work;
    assert.equal(f.sent.length, 0); assert.equal(f.state.clears, 0);
    assert.equal(f.state.submissionPendingRef.current, false);
  }
  // Send, steer and follow-up use the same gate (not one lock per button).
  const mixed = fixture();
  const context = {
    ...mixed.state, value: "original", attachedImages: mixed.images,
    isStreaming: false, workspaceUnavailable: null, onAudioUnlock() {},
    offersBuiltinSlashCommandWhileStreaming, canRunBuiltinSlashCommandWhileStreaming, isBareMcpCommand,
    runBuiltinCommand: async () => false, onBuiltinCommand: null,
    submitResolvedMessage: chatInputCallback("submitResolvedMessage", mixed.state),
    onSend: text => mixed.sent.push(text), onSteer: text => mixed.sent.push(text),
    onFollowUp: text => mixed.sent.push(text), onPromptWithStreamingBehavior: null,
  };
  const send = chatInputCallback("handleSend", context);
  const queue = chatInputCallback("sendQueued", context);
  const normal = send(); await Promise.resolve();
  await queue("steer"); await queue("followup");
  mixed.release(); await normal;
  assert.deepEqual(mixed.sent, ["original:original-id:old"]);
  assert.equal(mixed.state.clears, 1);

  const old = fixture(); const oldWork = old.run();
  old.state.submissionGenerationRef.current += 1;
  old.state.submissionPendingRef.current = true; // a new generation has started a submission
  old.release(); await oldWork;
  assert.equal(old.state.submissionPendingRef.current, true, "old completion must not unlock a new submission");
  assert.equal(old.sent.length, 0);

  const restored = fixture();
  let editor = "original";
  restored.state.clearInput = () => { editor = ""; };
  const restoreWork = chatInputCallback("submitResolvedMessage", restored.state)(
    "original", restored.images, () => { editor = `rejected${editor ? `\n\n${editor}` : ""}`; }, true,
  );
  restored.release(); await restoreWork;
  assert.equal(editor, "rejected", "queue clears before a synchronous rejection restores the submitted draft");

  const failed = fixture();
  failed.state.resolveSessionReferences = async () => { throw new Error("network"); };
  const retry = chatInputCallback("submitResolvedMessage", failed.state);
  await assert.rejects(retry("x", failed.images, () => {}), /network/);
  assert.equal(failed.state.submissionPendingRef.current, false);
  failed.state.resolveSessionReferences = async () => "ok";
  await chatInputCallback("submitResolvedMessage", failed.state)("x", failed.images, text => failed.sent.push(text));
  assert.equal(failed.sent.length, 1);
});

test("pasted project and chat files use the picker callback, without swallowing rich text or pure images", () => {
  const picture = new File(["fixture"], "pasted.png", { type: "image/png" });
  const doc = new File(["fixture"], "report.pdf", { type: "application/pdf" });
  const html = '<a href="https://example.com/">Report</a>';
  const item = (file) => ({ kind: "file", type: file.type, getAsFile: () => file });
  for (const chatOnly of [true, false]) {
    const attached = [], images = [];
    let value;
    const paste = chatInputCallback("handlePaste", {
      chatOnly, compact: false, LONG_PASTE_MIN_CHARACTERS: 2000,
      onAttachFiles: (files) => attached.push(Array.from(files)),
      processImageFiles: (files) => images.push(Array.from(files)),
      replaceLinksWithMarkdown,
      DOMParser: class {
        parseFromString(content) {
          assert.equal(content, html);
          return {
            querySelectorAll: () => [{ textContent: "Report", getAttribute: () => "https://example.com/" }],
            createRange: () => ({ setStart() {}, setEndBefore() {}, toString: () => "" }),
          };
        }
      },
      valueRef: { current: "" }, setValue: (text) => { value = text; },
      setHistoryMenuOpen() {}, updateAtQuery() {}, requestAnimationFrame() {},
    });
    function run({ files, items, text = "", rich = "" }) {
      let prevented = false;
      paste({
        clipboardData: { files, items, getData: (type) => type === "text/html" ? rich : text },
        currentTarget: { value: "", selectionStart: 0, selectionEnd: 0 },
        preventDefault() { prevented = true; },
      });
      return prevented;
    }
    assert.equal(run({ files: [picture, doc], items: [item(picture), item(doc)], text: "clipboard file path" }), true);
    assert.equal(run({ items: [item(doc)] }), true, "items-only clipboard also delivers files");
    assert.equal(run({ files: [picture] }), true);
    assert.equal(run({ files: [picture, doc], text: "Report", rich: html }), true);
    assert.equal(run({ text: "ordinary text" }), false);
    assert.deepEqual(attached, [[picture, doc], [doc]], "mixed files reach the picker callback once");
    assert.deepEqual(images, [[picture]]);
    assert.equal(value, "[Report](https://example.com/)");
  }
});

test("concurrent local attachment reads share the send gate and enforce live limits", async () => {
  const limit = CHAT_ATTACHMENT_MAX_FILE_BYTES;
  const reference = { id: "report", name: "report.pdf", size: 80_000_000,
    text: "Local file attachment (80000000 bytes). Use local tools to inspect the file at: /tmp/report.pdf" };
  assert.equal(localAttachmentByteSize(reference), reference.size);
  assert.equal(localAttachmentByteSize({ text: "Local ZIP attachment (123 bytes). ZIP path" }), 123);
  assert.equal(localAttachmentByteSize({ text: "Notes: Local file attachment (123 bytes)." }), undefined);
  assert.ok(createPastedTextAttachment("more text", [reference]).file, "reference costs only its inline text");

  function fixture(existing = []) {
    const state = {
      attachmentReadsRef: { current: new Set() }, attachedFilesRef: { current: existing },
      draftKeyRef: { current: "attachment-test-origin" }, attachmentClearVersionRef: { current: 0 },
      textareaRef: { current: {} }, value: "send with attachments", attachedImages: [],
      isStreaming: false, workspaceUnavailable: false, offersBuiltinSlashCommandWhileStreaming,
      onAudioUnlock() {}, onSend() {}, runBuiltinCommand: async () => false,
      submitResolvedMessage: async () => { state.sends += 1; }, sends: 0,
      setReadingAttachments: (reading) => { state.reading = reading; }, setAttachedFiles() {},
      prepareArchive: async () => reference, readChatTextAttachments, extractDocxText: undefined,
      checkChatAttachmentCapacity, CHAT_ATTACHMENT_MAX_FILES, getDraft, setDraft,
    };
    state.trackAttachmentRead = chatInputCallback("trackAttachmentRead", state);
    return { state, addText: chatInputCallback("addTextFiles", state), addArchives: chatInputCallback("addArchives", state),
      send: chatInputCallback("handleSend", state), queue: chatInputCallback("sendQueued", state) };
  }
  const failures = [];
  const f = fixture(Array.from({ length: CHAT_ATTACHMENT_MAX_FILES - 1 }, (_, i) => ({
    id: String(i), name: `${i}.txt`, text: "abc", size: 3,
  })));
  const read = f.addText([new File(["data"], "notes.txt", { type: "text/plain" })]);
  f.addArchives([new File(["fixture"], reference.name)], name => failures.push(name));
  assert.equal(f.state.reading, true);
  await f.send();
  await f.queue("steer");
  assert.equal(f.state.sends, 0);
  assert.equal((await read)[0]?.reason, "too-many");
  assert.equal(f.state.attachedFilesRef.current.length, CHAT_ATTACHMENT_MAX_FILES);
  assert.deepEqual(failures, []);
  assert.equal(f.state.reading, false);
  await f.send();
  assert.equal(f.state.sends, 1);

  const bytes = fixture([reference]);
  const first = bytes.addText([new File(["a".repeat(limit)], "first.txt", { type: "text/plain" })]);
  const second = bytes.addText([new File(["b".repeat(CHAT_ATTACHMENT_MAX_TOTAL_BYTES - limit)], "second.txt", { type: "text/plain" })]);
  const reasons = (await Promise.all([first, second])).flat().map(rejection => rejection.reason);
  assert.deepEqual(reasons, ["total-too-large"], "both reads fit alone, but not together");
  assert.equal(bytes.state.attachedFilesRef.current.length, 2);

  const switched = fixture();
  const oldKey = switched.state.draftKeyRef.current;
  try {
    const pending = switched.addText([new File(["draft A"], "a.txt", { type: "text/plain" })]);
    switched.state.draftKeyRef.current = "attachment-test-other";
    await pending;
    assert.equal(switched.state.attachedFilesRef.current.length, 0);
    assert.equal(getDraft(oldKey)?.files?.[0]?.text, "draft A");
    const cleared = switched.addText([new File(["discarded"], "discarded.txt", { type: "text/plain" })]);
    switched.state.attachmentClearVersionRef.current += 1;
    await cleared;
    assert.equal(switched.state.attachedFilesRef.current.length, 0);
  } finally {
    clearDraft(oldKey);
  }
});

test("local attachment references display actual sizes but are not saved as copied files", () => {
  const zip = { id: "zip", name: "folder.zip", size: 42, text: "Local ZIP attachment (4096 bytes). ZIP path" };
  const doc = { id: "pdf", name: "report.pdf", size: 43, text: "Local file attachment (8192 bytes). PDF path" };
  const note = { id: "notes", name: "notes.txt", size: 4, text: "note" };
  const files = [zip, doc, note];
  const draftKey = "attachment-reference-sizes";
  const folder = mkdtempSync(join(tmpdir(), "pi-attachment-references-"));
  setDraft(draftKey, { value: "", images: [], files });
  try {
    const composer = renderWithI18n(React.createElement(ChatInput, { draftKey, isStreaming: false, onSend() {} }));
    const transcript = renderWithI18n(React.createElement(AttachedFileList, { files }));
    for (const html of [composer, transcript]) {
      assert.match(html, /4\.0 KB/);
      assert.match(html, /8\.0 KB/);
    }
    saveAttachedFilesToFolder(folder, composeMessageWithAttachedFiles("", files));
    assert.deepEqual(readdirSync(join(folder, "attachments")), [note.name]);
    assert.equal(readFileSync(join(folder, "attachments", note.name), "utf8"), note.text);
  } finally {
    clearDraft(draftKey);
    rmSync(folder, { recursive: true });
  }
});

test("existing remote composer admits images and literal text but not local file injections or commands", async () => {
  const props = { onSend() {}, onAbort() {}, onAttachFiles() {}, cwd: "/repo" };
  const local = renderWithI18n(React.createElement(ChatInput, props));
  const remote = renderWithI18n(React.createElement(ChatInput, { ...props, remoteTask: true }));
  assert.match(local, /type="file"/);
  assert.match(local, /composer-attach-button/);
  assert.match(remote, /type="file"[^>]*accept="image\/\*"/);
  assert.match(remote, /composer-attach-button/);

  const images = [{ data: "YWJj", mimeType: "image/png", previewUrl: "blob:fixture" }];
  const msg = '/api/cloud uses @scope/pkg, @path, #"session" and D:/example/notes.txt';
  let cleared = 0;
  const sent = [];
  const state = {
    remoteTask: true,
    draftKey: "remote", draftKeyRef: { current: "remote" },
    submissionPendingRef: { current: false }, submissionGenerationRef: { current: 0 },
    attachmentClearVersionRef: { current: 0 }, valueRef: { current: msg },
    attachedImagesRef: { current: images }, attachedFilesRef: { current: [] },
    resolveSessionReferences() { assert.fail("must not fetch local session transcripts"); },
    composeMessageWithAttachedFiles() { assert.fail("must not serialize local files"); },
    modelSupportsImageInput, model: { provider: "p", modelId: "m" }, modelList: undefined,
    clearInput() { cleared += 1; },
  };
  const submit = chatInputCallback("submitResolvedMessage", state);
  const send = (text, attachments) => sent.push([text, attachments]);
  for (const blocked of ["  !echo local", "!!echo local", '<referenced-session>', '<attached_file name="private.txt">',
    "/swarm", "/swarm board", `/swarm ${"a".repeat(8001)}`]) {
    await submit(blocked, images, send);
    await submit(blocked, images, send, true);
  }
  state.attachedFilesRef.current = [{ text: "a local attachment" }];
  await submit(msg, images, send);
  await chatInputCallback("submitResolvedMessage", { ...state, attachedFilesRef: { current: [] },
    modelList: [{ provider: "p", id: "m", input: ["text"] }] })(msg, images, send);
  assert.deepEqual(sent, []);
  assert.equal(cleared, 0);
  state.attachedFilesRef.current = [];
  await submit(msg, images, send);
  await submit("", images, send, true);
  assert.deepEqual(sent, [[msg, images], ["", images]]);
  assert.equal(cleared, 2);

  const picture = new File(["fixture"], "pasted.png", { type: "image/png" });
  const privateFile = new File(["local data"], "private.txt", { type: "text/plain" });
  const pasted = [];
  const paste = chatInputCallback("handlePaste", { remoteTask: true, compact: false,
    processImageFiles: files => pasted.push(...files) });
  const clipboard = (data, consumed) => {
    let prevented = false;
    paste({ clipboardData: { ...data, getData() { assert.fail("must not read local file metadata or transform text"); } },
      preventDefault() { prevented = true; } });
    assert.equal(prevented, consumed);
  };
  clipboard({ items: [{ kind: "file", type: picture.type, getAsFile: () => picture }] }, true);
  clipboard({ files: [picture, privateFile] }, true);
  clipboard({ items: [{ kind: "file", type: privateFile.type }], files: [privateFile] }, true);
  clipboard({ items: [{ kind: "string", type: "text/plain" }] }, false);
  assert.deepEqual(pasted, [picture, picture]);

  // A WebView can ignore accept="image/*". The shared read path must still
  // filter its selection by MIME, size and remaining attachment count.
  const oversized = new File([Buffer.alloc(MAX_ATTACHED_IMAGE_BYTES + 1)], "large.png", { type: "image/png" });
  const reads = [];
  const appended = [];
  const read = chatInputCallback("readImageFiles", {
    compact: false, remoteTask: true, MAX_ATTACHED_IMAGES, MAX_ATTACHED_IMAGE_BYTES,
    attachedImagesRef: { current: Array(MAX_ATTACHED_IMAGES - 1).fill(images[0]) },
    pendingImageCountRef: { current: 0 }, attachmentClearVersionRef: { current: 0 },
    draftKeyRef: { current: "remote" }, textareaRef: { current: {} },
    async compressImageFile(file) { reads.push(file); return images[0]; },
    URL: { createObjectURL: () => "blob:preview" }, appendAttachedImages: value => appended.push(...value),
  });
  await read([privateFile, oversized, picture, picture]);
  assert.deepEqual(reads, [picture]);
  assert.deepEqual(appended.map(image => ({ ...image })), [{ ...images[0], previewUrl: "blob:preview" }]);

  for (const [remoteTask, remoteStart] of [[true, undefined], [false, {}], [false, undefined]]) {
    let draft = "";
    const insertText = chatInputCallback("insertText", { remoteTask, remoteStart, textareaRef: { current: null },
      setValue(update) { draft = update(draft); } });
    insertText('@"private notes.txt"', "local-file");
    assert.equal(draft, remoteTask || remoteStart ? "" : '@"private notes.txt"');
    insertText("@path");
    assert.ok(draft.endsWith("@path"));
  }
});

test("an existing cloud session handles /swarm board before either send or the streaming queue", async () => {
  const calls = { opens: 0, clears: 0 };
  const context = {
    value: "  /swarm board \n", remoteTask: true,
    attachedImages: [], attachedImagesRef: { current: [] }, attachedFilesRef: { current: [] },
    onOpenSwarmBoard() { calls.opens += 1; },
    clearInput() { calls.clears += 1; },
    onSend() { assert.fail("must not send the board command"); },
    onFollowUp() { assert.fail("must not queue the board command"); },
    submitResolvedMessage() { assert.fail("must handle the board command before cloud submission"); },
  };
  const board = chatInputCallback("openSwarmBoardFromInput", context);
  assert.equal(board("/swarm board docs"), false);
  await chatInputCallback("handleSend", { ...context, openSwarmBoardFromInput: board })();
  await chatInputCallback("sendQueued", { ...context, openSwarmBoardFromInput: board })("followup");
  assert.deepEqual(calls, { opens: 2, clears: 2 });
});

test("new remote task shares the image editor, not local files or commands", async () => {
  const draftKey = "cloud-start-test";
  const image = { data: "YWJj", mimeType: "image/png", previewUrl: "blob:fixture" };
  setDraft(draftKey, { value: "preserved text", images: [image], files: [{ id: "file", text: "local secret", size: 12, name: "private.txt" }] });
  try {
    const html = renderWithI18n(React.createElement(ChatInput, { isStreaming: false, draftKey, onSend() {},
      remoteStart: { controls: "remote controls", blocked: true, sending: false, sendLabel: "Send" } }));
    assert.match(html, /class="chat-input-textarea"[^>]*>preserved text<\/textarea>/);
    assert.match(html, /accept="image\/\*"/);
    assert.match(html, /data:image\/png;base64,YWJj/);
    assert.match(html, /data-action="send"[^>]*\bdisabled/);
    assert.doesNotMatch(html, /private\.txt|local secret/);
  } finally { clearDraft(draftKey); }

  const dispatched = [];
  const state = {
    value: "", attachedImages: [image], attachedFilesRef: { current: [] },
    remoteStart: { blocked: false, sending: false }, model: { provider: "p", modelId: "m" }, modelList: undefined,
    modelSupportsImageInput, onAudioUnlock: undefined,
    onSend: (text, images) => dispatched.push([text, images]),
    runBuiltinCommand() { assert.fail("must not run local commands"); },
    submitResolvedMessage() { assert.fail("must not resolve local context or clear optimistically"); },
  };
  for (const override of [
    { remoteStart: { blocked: true } }, { remoteStart: { sending: true } },
    { attachmentReadsRef: { current: new Set([Promise.resolve()]) } },
    { value: "!local command" }, { value: "<referenced-session>" },
    { modelList: [{ provider: "p", id: "m", input: ["text"] }] },
  ]) await chatInputCallback("handleSend", { ...state, ...override })();
  assert.deepEqual(dispatched, []);
  await chatInputCallback("handleSend", state)();
  const literal = '/api/cloud uses @scope/pkg, @path, #"session" and D:/example/notes.txt';
  await chatInputCallback("handleSend", { ...state, value: literal })();
  assert.deepEqual(dispatched, [["", [image]], [literal, [image]]]);

  const pasted = [];
  const paste = chatInputCallback("handlePaste", { remoteStart: {}, remoteTask: false, compact: false,
    processImageFiles: files => pasted.push(...files) });
  const file = new File(["fixture"], "pasted.png", { type: "image/png" });
  let prevented = false;
  paste({ clipboardData: { items: [{ type: file.type, getAsFile: () => file }] }, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(pasted, [file]);
  paste({ clipboardData: { items: [{ type: "text/plain" }], getData() { assert.fail("must leave text to the editor"); } },
    preventDefault() { assert.fail("must keep native text paste"); } });
});

test("the draft takes its text's direction (#1895)", () => {
  // `dir="auto"`: a Persian or Arabic draft aligns and punctuates from the right,
  // an English one as before.
  const html = renderWithI18n(React.createElement(ChatInput, { onSend() {}, onAbort() {} }));
  assert.match(html, /<textarea[^>]*\bdir="auto"/);
});

test("mid-text slash completion preserves drafted text and prepends the command to index 0", async () => {
  const { applySlashCompletion, extractSlashQuery } = await jiti.import("@/lib/slash-completion.ts");
  const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(source, /\bextractSlashQuery\(/, "ChatInput must derive slash queries from caret-aware extractSlashQuery");

  let nextValue = "";
  let nextCursor = null;
  let selection = null;
  let menuOpen = true;
  let atCleared = false;
  let hashCleared = false;
  const frames = [];
  const draft = "帮我重构这个模块 /rev";
  const slashMatch = extractSlashQuery(draft, draft.length);
  const apply = chatInputCallback("applySlashCommand", {
    BUILTIN_SLASH_COMMANDS: [{ name: "compact", description: "chat.commandCompact", source: "builtin" }],
    slashCommands: [
      { name: "skill:old", description: "Old skill", source: "skill" },
      { name: "skill:review", description: "Review changes", source: "skill" },
    ],
    cloudComposer: false,
    slashMatch,
    valueRef: { current: draft },
    textareaRef: {
      current: {
        selectionStart: draft.length,
        style: {},
        scrollHeight: 24,
        focus() {},
        setSelectionRange(start, end) { selection = [start, end]; },
      },
    },
    extractSlashQuery,
    applySlashCompletion,
    setValue(v) { nextValue = v; },
    setSlashCursor(c) { nextCursor = c; },
    setSlashMenuOpen(open) { menuOpen = open; },
    setSlashActiveIndex() {},
    setAtQuery(q) { if (q === null) atCleared = true; },
    setHashQuery(q) { if (q === null) hashCleared = true; },
    requestAnimationFrame(fn) { frames.push(fn); },
  });

  apply({ name: "skill:review", description: "Review changes", source: "skill" });
  assert.equal(nextValue, "/skill:review 帮我重构这个模块");
  assert.equal(nextCursor, 22);
  assert.deepEqual(selection, [22, 22], "place the caret before the next edit can begin");
  // Select all and replace the draft before the next paint (as Playwright fill does).
  selection = [0, nextValue.length];
  for (const frame of frames) frame();
  const replacement = "帮我重构这个模块/he";
  assert.equal(nextValue.slice(0, selection[0]) + replacement + nextValue.slice(selection[1]), replacement);
  assert.equal(menuOpen, false);
  assert.equal(atCleared, true);
  assert.equal(hashCleared, true);
});

