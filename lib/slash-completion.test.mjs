import assert from "node:assert/strict";
import test from "node:test";
import { applySlashCompletion, extractSlashQuery } from "./slash-completion.ts";

test("extractSlashQuery matches leading slash tokens", () => {
  assert.deepEqual(extractSlashQuery("/", 1), {
    start: 0, end: 1, query: "", atStart: true,
  });
  assert.deepEqual(extractSlashQuery("/Rev", 4), {
    start: 0, end: 4, query: "rev", atStart: true,
  });
  assert.deepEqual(extractSlashQuery("/skill:review", 13), {
    start: 0, end: 13, query: "skill:review", atStart: true,
  });
  // Caret inside leading slash token before existing text.
  assert.deepEqual(extractSlashQuery("/rev 帮我重构这个模块", 4), {
    start: 0, end: 4, query: "rev", atStart: true,
  });
  assert.deepEqual(extractSlashQuery("/帮我重构这个模块", 1), {
    start: 0, end: 1, query: "", atStart: true,
  });
});

test("extractSlashQuery matches mid-text slash after whitespace and CJK text", () => {
  assert.deepEqual(extractSlashQuery("帮我重构这个模块 /", 10), {
    start: 9, end: 10, query: "", atStart: false,
  });
  assert.deepEqual(extractSlashQuery("帮我重构这个模块 /Rev", 13), {
    start: 9, end: 13, query: "rev", atStart: false,
  });
  assert.deepEqual(extractSlashQuery("第一行需求\n/goal", 11), {
    start: 6, end: 11, query: "goal", atStart: false,
  });
  assert.deepEqual(extractSlashQuery("fix this bug /goal", 18), {
    start: 13, end: 18, query: "goal", atStart: false,
  });
  // Chinese text and punctuation without an intervening space.
  assert.deepEqual(extractSlashQuery("帮我重构这个模块/", 9), {
    start: 8, end: 9, query: "", atStart: false,
  });
  assert.deepEqual(extractSlashQuery("帮我重构这个模块/goal", 13), {
    start: 8, end: 13, query: "goal", atStart: false,
  });
  assert.deepEqual(extractSlashQuery("帮我重构这个模块，/rev", 13), {
    start: 9, end: 13, query: "rev", atStart: false,
  });
  assert.deepEqual(extractSlashQuery("帮我重构这个模块。/", 10), {
    start: 9, end: 10, query: "", atStart: false,
  });
  // Caret in the middle of existing text.
  assert.deepEqual(extractSlashQuery("帮我 /rev 重构这个模块", 7), {
    start: 3, end: 7, query: "rev", atStart: false,
  });
});

test("extractSlashQuery ignores URLs, paths, ASCII pairs, CJK paths, and distant carets", () => {
  for (const text of [
    "https://example.com/foo",
    "http://localhost:30141",
    "src/components/ChatInput.tsx",
    "./scripts/run.mjs",
    "../lib/foo.ts",
    "~/Documents/a",
    "/usr/local/bin",
    "/foo/",
    "//",
    "// comment",
    "1/2",
    "A/B",
    "and/or",
    "Ctrl/Cmd",
    "regex(/abc)",
    "foo(\"/bar\")",
    "路径/中文目录/",
    "帮我看看/home/用户/文件",
    "帮我看看 /etc/hosts",
    "帮我重构 /rev 之后再测试",
  ]) {
    assert.equal(extractSlashQuery(text, text.length), null, `should not trigger for: ${text}`);
  }
});

test("extractSlashQuery keeps null-cursor and cloudComposer leading-only", () => {
  // Restoring a draft without caret activity must not open a mid-text popup.
  assert.equal(extractSlashQuery("帮我重构 /rev", null), null);
  assert.deepEqual(extractSlashQuery("/copy", null), {
    start: 0, end: 5, query: "copy", atStart: true,
  });
  assert.equal(extractSlashQuery("/usr/bin", null), null);

  // Cloud composer only allows leading /swarm (with optional leading whitespace).
  assert.deepEqual(extractSlashQuery("  /sw", 5, { cloudComposer: true }), {
    start: 2, end: 5, query: "sw", atStart: true,
  });
  assert.equal(extractSlashQuery("run task /sw", 12, { cloudComposer: true }), null);
});

test("applySlashCompletion completes leading slash commands while keeping Pi's ASCII space", () => {
  assert.deepEqual(
    applySlashCompletion("/rev", extractSlashQuery("/rev", 4), "skill:review"),
    { value: "/skill:review ", cursor: 14 },
  );
  assert.deepEqual(
    applySlashCompletion("/rev 帮我重构", extractSlashQuery("/rev 帮我重构", 4), "skill:review"),
    { value: "/skill:review 帮我重构", cursor: 14 },
  );
  assert.deepEqual(
    applySlashCompletion("/帮我重构", extractSlashQuery("/帮我重构", 1), "skill:review"),
    { value: "/skill:review 帮我重构", cursor: 14 },
  );
  // Pi SDK splits commands/skills on ASCII space (" "), not "\n".
  assert.deepEqual(
    applySlashCompletion("/rev\n帮我重构", extractSlashQuery("/rev\n帮我重构", 4), "skill:review"),
    { value: "/skill:review \n帮我重构", cursor: 14 },
  );
});

test("applySlashCompletion moves mid-text slash selection to index 0 and preserves drafted text", () => {
  const withSpace = "帮我重构这个模块 /rev";
  assert.deepEqual(
    applySlashCompletion(withSpace, extractSlashQuery(withSpace, withSpace.length), "skill:review"),
    { value: "/skill:review 帮我重构这个模块", cursor: 22 },
  );

  const withoutSpace = "帮我重构这个模块/goal";
  assert.deepEqual(
    applySlashCompletion(withoutSpace, extractSlashQuery(withoutSpace, withoutSpace.length), "goal"),
    { value: "/goal 帮我重构这个模块", cursor: 14 },
  );

  const withNewline = "第一行需求\n第二行需求\n/goal";
  assert.deepEqual(
    applySlashCompletion(withNewline, extractSlashQuery(withNewline, withNewline.length), "goal"),
    { value: "/goal 第一行需求\n第二行需求", cursor: 17 },
  );

  const midSentence = "帮我 /rev 重构这个模块";
  assert.deepEqual(
    applySlashCompletion(midSentence, extractSlashQuery(midSentence, 7), "skill:review"),
    { value: "/skill:review 帮我 重构这个模块", cursor: 17 },
  );

  const midNoSpaces = "帮我/rev重构";
  assert.deepEqual(
    applySlashCompletion(midNoSpaces, extractSlashQuery(midNoSpaces, 6), "skill:review"),
    { value: "/skill:review 帮我重构", cursor: 16 },
  );

  const whitespaceOnly = "   /rev";
  assert.deepEqual(
    applySlashCompletion(whitespaceOnly, extractSlashQuery(whitespaceOnly, whitespaceOnly.length), "skill:review"),
    { value: "/skill:review ", cursor: 14 },
  );
});

test("applySlashCompletion replaces an existing known leading command but keeps leading paths intact", () => {
  const known = new Set(["compact", "goal", "skill:old", "skill:review"]);

  const replaceKnown = "/skill:old 帮我重构这个模块 /rev";
  assert.deepEqual(
    applySlashCompletion(replaceKnown, extractSlashQuery(replaceKnown, replaceKnown.length), "skill:review", known),
    { value: "/skill:review 帮我重构这个模块", cursor: 22 },
  );

  const replaceKnownNewline = "/goal\n第一行 /rev";
  assert.deepEqual(
    applySlashCompletion(replaceKnownNewline, extractSlashQuery(replaceKnownNewline, replaceKnownNewline.length), "skill:review", known),
    { value: "/skill:review \n第一行", cursor: 18 },
  );

  const keepAbsolutePath = "/Users/me/app.ts 帮我改一下 /rev";
  assert.deepEqual(
    applySlashCompletion(keepAbsolutePath, extractSlashQuery(keepAbsolutePath, keepAbsolutePath.length), "skill:review", known),
    { value: "/skill:review /Users/me/app.ts 帮我改一下", cursor: 36 },
  );

  const keepUnknownLeading = "/tmp 帮我看看 /rev";
  assert.deepEqual(
    applySlashCompletion(keepUnknownLeading, extractSlashQuery(keepUnknownLeading, keepUnknownLeading.length), "skill:review", known),
    { value: "/skill:review /tmp 帮我看看", cursor: 23 },
  );
});
