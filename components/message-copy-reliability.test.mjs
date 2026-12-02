import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const messageSource = readFileSync(new URL("./MessageView.tsx", import.meta.url), "utf8");
const mermaidSource = readFileSync(new URL("./MermaidBlock.tsx", import.meta.url), "utf8");
const markdownSource = readFileSync(new URL("./MarkdownBody.tsx", import.meta.url), "utf8");
const themeSource = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** Every `<button …>` opening tag that contains `marker`. */
function copyButtonTags(source, marker) {
  const tags = [];
  for (let at = source.indexOf(marker); at !== -1; at = source.indexOf(marker, at + 1)) {
    const start = source.lastIndexOf("<button", at);
    if (start === -1) continue;
    tags.push(openingTag(source, start));
  }
  return tags;
}

function openingTag(source, start) {
  let depth = 0;
  for (let index = start + "<button".length; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{" || char === "(" || char === "[") depth += 1;
    else if (char === "}" || char === ")" || char === "]") depth -= 1;
    else if (char === ">" && depth === 0) return source.slice(start, index + 1);
  }
  throw new Error("unterminated button tag");
}

function ruleBody(selector) {
  const at = themeSource.indexOf(`${selector} {`);
  assert.notEqual(at, -1, `missing rule for ${selector}`);
  return themeSource.slice(at, themeSource.indexOf("}", at));
}

test("every message copy button keeps focus and the text selection on mousedown", () => {
  const buttons = [...copyButtonTags(messageSource, "onClick={copyContent}"), ...copyButtonTags(mermaidSource, "onClick={copy}"), ...copyButtonTags(markdownSource, "onClick={copy}")];
  assert.equal(buttons.length, 5, "UserMessage, AssistantMessage, CustomMessageView, CodeBlock and MathDisplay each have one copy button");
  for (const tag of buttons) {
    assert.match(tag, /type="button"/, `${tag.slice(0, 60)} needs type="button"`);
    assert.match(tag, /onMouseDown=\{\(e\) => e\.preventDefault\(\)\}/, `${tag.slice(0, 60)} must not steal focus or drop the selection first`);
  }
});

test("message actions never rest on pointer-events: none", () => {
  const resting = ruleBody(".message-copy-actions,\n.user-msg-actions,\n.message-copy-action");
  assert.match(resting, /pointer-events: auto !important;/);
  assert.doesNotMatch(resting, /pointer-events: none/);
  assert.match(resting, /opacity: 0\.65;/);
});

test("the hover reveal only changes opacity", () => {
  const reveal = ruleBody(
    ".message-user:hover .message-copy-actions,\n.message-user:focus-within .message-copy-actions,\n"
    + ".message-user:hover .user-msg-actions,\n.message-user:focus-within .user-msg-actions,\n"
    + ".message-assistant:hover .message-copy-action,\n.message-assistant:focus-within .message-copy-action",
  );
  assert.match(reveal, /opacity: 1;/);
  assert.doesNotMatch(reveal, /pointer-events/);
});

/** `copyText(…)` chains in one source file, each cut at its statement's `;`. */
function copyTextChains(source) {
  const chains = [];
  for (let at = source.indexOf("copyText("); at !== -1; at = source.indexOf("copyText(", at + 1)) {
    let depth = 0;
    let index = at + "copyText".length;
    for (; index < source.length; index += 1) {
      const char = source[index];
      if (char === "(" || char === "[" || char === "{") depth += 1;
      else if (char === ")" || char === "]" || char === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    let end = index + 1;
    for (depth = 0; end < source.length; end += 1) {
      const char = source[end];
      if (char === "(" || char === "[" || char === "{") depth += 1;
      else if (char === ")" || char === "]" || char === "}") depth -= 1;
      else if (char === ";" && depth === 0) break;
    }
    chains.push(source.slice(at, end));
  }
  return chains;
}

test("every copy call rejects safely instead of showing a false 'copied'", () => {
  const files = ["AppErrorView", "AppShell", "ArtifactView", "MarkdownBody", "MermaidBlock", "MessageView", "RelaySection", "RemoteAccessSection"]
    .map((name) => [`components/${name}.tsx`, readFileSync(new URL(`./${name}.tsx`, import.meta.url), "utf8")])
    .concat([["hooks/useFileContextMenu.ts", readFileSync(new URL("../hooks/useFileContextMenu.ts", import.meta.url), "utf8")]]);
  let checked = 0;
  for (const [file, source] of files) {
    for (const chain of copyTextChains(source)) {
      // A superseded or failed copy must not surface as an unhandled rejection…
      assert.match(chain, /\.catch\(|,\s*\(\s*\)\s*=>|,\s*\(\w+\)\s*=>/, `${file} copy chain has no rejection handler: ${chain}`);
      checked += 1;
    }
  }
  assert.equal(checked, 12, "three in MessageView, MermaidBlock, MarkdownBody, AppShell, ArtifactView, AppErrorView, "
    + "RelaySection, RemoteAccessSection and the file menu's copy and copy-path");
});
