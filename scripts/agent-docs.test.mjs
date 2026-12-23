import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  NEXTJS_BLOCK_BEGIN,
  NEXTJS_BLOCK_END,
  ROOT_AGENTS_MAX_BYTES,
  extractRelativeMarkdownLinks,
  findBrokenMarkdownLinks,
  findDeletedFileMentions,
  findMissingTestRefs,
  utf8ByteLength,
  validateAgentDocsRepo,
  validateEditionAlignment,
  validateNextJsManagedBlock,
} from "./agent-docs.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

test("utf8ByteLength normalizes CRLF and counts multibyte UTF-8 accurately", () => {
  assert.equal(utf8ByteLength("a\r\nb\r\n"), utf8ByteLength("a\nb\n"));
  assert.equal(utf8ByteLength("中文"), 6);
});

test("Next.js managed block validation accepts valid/absent blocks and rejects malformed ones", () => {
  assert.deepEqual(validateNextJsManagedBlock("# Plain doc\n"), []);
  assert.deepEqual(
    validateNextJsManagedBlock(`# Doc\n${NEXTJS_BLOCK_BEGIN}\nbody\n${NEXTJS_BLOCK_END}\n`),
    [],
  );
  assert.ok(validateNextJsManagedBlock(`${NEXTJS_BLOCK_BEGIN}\nunclosed`).length > 0);
  assert.ok(validateNextJsManagedBlock(`stray\n${NEXTJS_BLOCK_END}`).length > 0);
  assert.ok(validateNextJsManagedBlock(`${NEXTJS_BLOCK_END}\n${NEXTJS_BLOCK_BEGIN}`).length > 0);
  assert.ok(
    validateNextJsManagedBlock(
      `${NEXTJS_BLOCK_BEGIN}\na\n${NEXTJS_BLOCK_END}\n${NEXTJS_BLOCK_BEGIN}\nb\n${NEXTJS_BLOCK_END}`,
    ).length > 0,
  );
});

test("relative link extraction ignores URLs, anchors, and code blocks while keeping fragments clean", () => {
  const md = [
    "[ok](docs/agents/fork-ui.md#layout)",
    "[ext](https://example.com/foo.md)",
    "[anchor](#section)",
    "`[ignored](missing.md)`",
    "```md",
    "[fenced](also-missing.md)",
    "```",
  ].join("\n");
  assert.deepEqual(extractRelativeMarkdownLinks(md), ["docs/agents/fork-ui.md"]);
});

test("broken links and missing test refs catch bad paths while allowing dynamic route brackets and globs", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-agent-docs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "docs/agents"), { recursive: true });
  await mkdir(join(dir, "app/api/sessions/[id]/export"), { recursive: true });
  await writeFile(join(dir, "docs/agents/target.md"), "# target\n");
  await writeFile(join(dir, "app/api/sessions/[id]/export/route.test.mjs"), "// ok\n");

  const valid = [
    "[good](docs/agents/target.md#top)",
    "Runs `app/api/sessions/[id]/export/route.test.mjs` and `scripts/*.test.mjs` and `SessionSidebar.test.mjs`.",
  ].join("\n");
  assert.deepEqual(findBrokenMarkdownLinks(dir, "AGENTS.md", valid), []);
  assert.deepEqual(findMissingTestRefs(dir, "AGENTS.md", valid), []);

  const invalid = [
    "[missing](docs/agents/nope.md)",
    "Broken ref: `app/api/agent/events-route.test.mjs`.",
  ].join("\n");
  assert.equal(findBrokenMarkdownLinks(dir, "AGENTS.md", invalid).length, 1);
  assert.equal(findMissingTestRefs(dir, "AGENTS.md", invalid).length, 1);
});

test("deleted upstream file detector catches live refs without false positives on prose or URLs", () => {
  const safe = [
    "This demo describes an unrelated feature.",
    "See https://github.com/agegr/pi-web/blob/main/lib/session-tree.ts for upstream history.",
    "```ts",
    "// lib/session-tree.ts inside a fenced example",
    "```",
  ].join("\n");
  assert.deepEqual(findDeletedFileMentions("docs/agents/fork-ui.md", safe), []);

  const bad = [
    "Archive behavior no longer uses `lib/session-tree.ts`.",
    "The old `demo/index.html` site was removed.",
  ].join("\n");
  const hits = findDeletedFileMentions("docs/agents/fork-ui.md", bad);
  assert.equal(hits.length, 2);
});

test("edition alignment enforces Beta vs Stable scope rules", () => {
  assert.deepEqual(
    validateEditionAlignment("# Pi Agent Beta\nSee [FORK.md](FORK.md).\n", "beta"),
    [],
  );
  assert.deepEqual(
    validateEditionAlignment("# Pi Agent (Stable, local-only)\nSee [FORK.md](FORK.md).\n", "stable"),
    [],
  );
  assert.ok(validateEditionAlignment("# Pi Agent\nNo fork link.\n", "beta").length >= 2);
  assert.ok(
    validateEditionAlignment(
      "# Pi Agent (Stable, local-only)\nSee [FORK.md](FORK.md) and [relay](docs/remote-relay.md).\n",
      "stable",
    ).length > 0,
  );
});

test("budget fixture rejects oversized AGENTS.md and accepts compact ones", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-agent-docs-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "src-tauri"), { recursive: true });
  await writeFile(join(dir, "src-tauri/tauri.windows.conf.json"), JSON.stringify({ identifier: "com.denistang.pi-agent-beta" }));
  await writeFile(join(dir, "FORK.md"), "# Fork\n");
  await writeFile(join(dir, "AGENTS.md"), "# Pi Agent Beta\nSee [FORK.md](FORK.md).\n");
  assert.deepEqual(validateAgentDocsRepo(dir), []);

  await writeFile(
    join(dir, "AGENTS.md"),
    `# Pi Agent Beta\nSee [FORK.md](FORK.md).\n${"x".repeat(ROOT_AGENTS_MAX_BYTES)}\n`,
  );
  const errors = validateAgentDocsRepo(dir);
  assert.ok(errors.some((e) => e.includes(`max ${ROOT_AGENTS_MAX_BYTES} bytes`)));
});

test("repo fork docs and AGENTS.md links, test refs, and markers stay valid", () => {
  // Commit 1 enables the structural checks that already pass before root prose pruning;
  // Commit 2 tightens checkRootBudget / checkRootEdition / checkRootDeletedPaths on the slimmed AGENTS.md.
  assert.deepEqual(
    validateAgentDocsRepo(repoRoot, {
      checkRootBudget: false,
      checkRootEdition: false,
      checkRootDeletedPaths: false,
    }),
    [],
  );
});
