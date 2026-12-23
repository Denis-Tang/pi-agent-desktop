// Structural guards for repo agent-facing documentation (AGENTS.md, FORK.md,
// and docs/agents/fork-*.md). Keeps root instructions compact enough that
// agent hosts never truncate them, catches dead relative links and missing test
// paths, prevents fork docs from pointing at retired upstream files, and keeps
// Beta vs Stable root instructions aligned with the desktop build identity.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { DELETED_UPSTREAM_FILES } from "./deleted-upstream-files.mjs";

export const NEXTJS_BLOCK_BEGIN = "<!-- BEGIN:nextjs-agent-rules -->";
export const NEXTJS_BLOCK_END = "<!-- END:nextjs-agent-rules -->";
export const ROOT_AGENTS_MAX_BYTES = 6144;
export const BETA_APP_IDENTIFIER = "com.denistang.pi-agent-beta";

const STABLE_FORBIDDEN_DOC_REFS = [
  "docs/remote-relay.md",
  "docs/remote-relay-deploy.md",
  "docs/agents/cloud-workspaces.md",
  "docs/agents/native-debian.md",
];

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** UTF-8 byte length normalized to LF so CRLF checkouts do not drift. */
export function utf8ByteLength(text) {
  return Buffer.byteLength(text.replace(/\r\n/g, "\n"), "utf8");
}

/** Determine whether the checkout targets the Windows Beta or Stable edition. */
export function detectDesktopEdition(rootDir) {
  const winConf = resolve(rootDir, "src-tauri/tauri.windows.conf.json");
  const baseConf = resolve(rootDir, "src-tauri/tauri.conf.json");
  const readId = (file) => {
    if (!existsSync(file)) return "";
    try {
      return JSON.parse(readFileSync(file, "utf8")).identifier ?? "";
    } catch {
      return "";
    }
  };
  const id = readId(winConf) || readId(baseConf);
  return id === BETA_APP_IDENTIFIER ? "beta" : "stable";
}

/** Strip fenced code blocks (``` or ~~~) while preserving line count. */
export function stripFencedCodeBlocks(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let fence = null;
  return lines
    .map((line) => {
      const match = line.match(/^\s*(`{3,}|~{3,})/);
      if (!fence && match) {
        fence = match[1][0].repeat(match[1].length);
        return "";
      }
      if (fence && new RegExp(`^\\s*${escapeRegex(fence[0])}{${fence.length},}\\s*$`).test(line)) {
        fence = null;
        return "";
      }
      return fence ? "" : line;
    })
    .join("\n");
}

/** Validate Next.js's auto-maintained marker block inside AGENTS.md. */
export function validateNextJsManagedBlock(markdown) {
  const errors = [];
  const begins = [...markdown.matchAll(new RegExp(escapeRegex(NEXTJS_BLOCK_BEGIN), "g"))].map((m) => m.index);
  const ends = [...markdown.matchAll(new RegExp(escapeRegex(NEXTJS_BLOCK_END), "g"))].map((m) => m.index);
  if (begins.length > 1) errors.push(`duplicate ${NEXTJS_BLOCK_BEGIN} markers (${begins.length})`);
  if (ends.length > 1) errors.push(`duplicate ${NEXTJS_BLOCK_END} markers (${ends.length})`);
  if (begins.length !== ends.length) {
    errors.push(`unpaired Next.js agent block markers (begin=${begins.length}, end=${ends.length})`);
  } else if (begins.length === 1 && begins[0] > ends[0]) {
    errors.push(`${NEXTJS_BLOCK_END} appears before ${NEXTJS_BLOCK_BEGIN}`);
  }
  return errors;
}

/** Extract repo-relative Markdown link targets (excluding URLs, anchors, and code). */
export function extractRelativeMarkdownLinks(markdown) {
  const withoutFences = stripFencedCodeBlocks(markdown);
  const withoutInlineCode = withoutFences.replace(/`[^`\n]+`/g, "");
  const targets = [];
  for (const match of withoutInlineCode.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const raw = match[1].replace(/^<|>$/g, "");
    if (!raw || raw.startsWith("#")) continue;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) continue;
    const cleanPath = raw.split(/[?#]/, 1)[0];
    if (cleanPath) targets.push(cleanPath);
  }
  return targets;
}

/** Find relative Markdown links in `docRelPath` whose resolved file does not exist. */
export function findBrokenMarkdownLinks(rootDir, docRelPath, markdown) {
  const docDir = dirname(resolve(rootDir, docRelPath));
  const broken = [];
  for (const target of extractRelativeMarkdownLinks(markdown)) {
    const resolved = target.startsWith("/")
      ? resolve(rootDir, target.slice(1))
      : resolve(docDir, target);
    if (!existsSync(resolved)) broken.push(`${docRelPath}: broken link -> ${target}`);
  }
  return broken;
}

/** Find backticked repo-relative `*.test.mjs` paths that do not exist on disk. */
export function findMissingTestRefs(rootDir, docRelPath, markdown) {
  const withoutFences = stripFencedCodeBlocks(markdown);
  const missing = [];
  const seen = new Set();
  for (const match of withoutFences.matchAll(/`([^`\n]+)`/g)) {
    const token = match[1].trim();
    // Only check explicit repo-relative paths containing `/` and ending with `.test.mjs`,
    // skipping glob patterns or shell command snippets.
    if (!token.includes("/") || token.includes("*") || /\s/.test(token)) continue;
    if (!token.endsWith(".test.mjs")) continue;
    const normalized = token.replace(/^\.\//, "");
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (!existsSync(resolve(rootDir, normalized))) {
      missing.push(`${docRelPath}: missing test file -> ${token}`);
    }
  }
  return missing;
}

/**
 * Find references to deleted upstream files. Short top-level names like `demo`
 * only match path-like forms (`demo/` or `](demo)`), preventing prose false
 * positives; slashed paths match on path boundaries outside external URLs.
 */
export function findDeletedFileMentions(docRelPath, markdown, deletedFiles = DELETED_UPSTREAM_FILES) {
  const withoutFences = stripFencedCodeBlocks(markdown);
  const hits = [];
  for (const deleted of deletedFiles) {
    const clean = deleted.replace(/^\/+|\/+$/g, "");
    const pattern = clean.includes("/")
      ? new RegExp(`(?<![A-Za-z0-9_./:-])${escapeRegex(clean)}(?![A-Za-z0-9_./-])`)
      : new RegExp(`(?:\`${escapeRegex(clean)}/[^\`]*\`|\\]\\(${escapeRegex(clean)}(?:/[^)]*)?\\))`);
    const lines = withoutFences.split("\n");
    for (let i = 0; i < lines.length; i++) {
      // Skip external URLs that merely share a path suffix.
      const lineWithoutUrls = lines[i].replace(/https?:\/\/\S+/g, "");
      if (pattern.test(lineWithoutUrls)) {
        hits.push(`${docRelPath}:${i + 1}: references deleted upstream path ${clean}`);
      }
    }
  }
  return hits;
}

/** Verify root AGENTS.md aligns with the active desktop edition (beta vs stable). */
export function validateEditionAlignment(rootMarkdown, edition) {
  const errors = [];
  const links = extractRelativeMarkdownLinks(rootMarkdown).map((p) => posix.normalize(p));
  if (!links.includes("FORK.md")) {
    errors.push("AGENTS.md must link FORK.md for edition identity and release rules");
  }
  if (edition === "beta") {
    if (!/\bPi Agent Beta\b/.test(rootMarkdown)) {
      errors.push("Beta AGENTS.md must identify the Pi Agent Beta edition and its Stable separation");
    }
  } else {
    if (!/\bStable\b/i.test(rootMarkdown) || !/\blocal-only\b/i.test(rootMarkdown)) {
      errors.push("Stable AGENTS.md must explicitly state local-only Stable scope");
    }
    for (const forbidden of STABLE_FORBIDDEN_DOC_REFS) {
      if (links.includes(forbidden) || rootMarkdown.includes(forbidden)) {
        errors.push(`Stable AGENTS.md must not advertise Beta-only doc ${forbidden}`);
      }
    }
  }
  return errors;
}

/** List tracked fork-owned docs under docs/agents/fork-*.md. */
export function listForkAgentDocs(rootDir) {
  const dir = resolve(rootDir, "docs/agents");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^fork-.*\.md$/.test(name))
    .sort()
    .map((name) => `docs/agents/${name}`);
}

/**
 * Run all agent-doc structural checks against a repository root.
 */
export function validateAgentDocsRepo(
  rootDir,
  {
    maxRootBytes = ROOT_AGENTS_MAX_BYTES,
    checkRootBudget = true,
    checkRootEdition = true,
    checkRootDeletedPaths = true,
  } = {},
) {
  const errors = [];
  const rootPath = resolve(rootDir, "AGENTS.md");
  if (!existsSync(rootPath)) {
    return ["AGENTS.md is missing"];
  }
  const rootText = readFileSync(rootPath, "utf8");
  const rootBytes = utf8ByteLength(rootText);

  if (checkRootBudget && rootBytes > maxRootBytes) {
    errors.push(`AGENTS.md is ${rootBytes} bytes (max ${maxRootBytes} bytes)`);
  }
  errors.push(...validateNextJsManagedBlock(rootText));
  errors.push(...findBrokenMarkdownLinks(rootDir, "AGENTS.md", rootText));
  errors.push(...findMissingTestRefs(rootDir, "AGENTS.md", rootText));
  if (checkRootDeletedPaths) {
    errors.push(...findDeletedFileMentions("AGENTS.md", rootText));
  }
  if (checkRootEdition) {
    errors.push(...validateEditionAlignment(rootText, detectDesktopEdition(rootDir)));
  }

  const forkDocs = ["FORK.md", ...listForkAgentDocs(rootDir)].filter((p) => existsSync(resolve(rootDir, p)));
  for (const rel of forkDocs) {
    const text = readFileSync(resolve(rootDir, rel), "utf8");
    errors.push(...findBrokenMarkdownLinks(rootDir, rel, text));
    errors.push(...findMissingTestRefs(rootDir, rel, text));
    errors.push(...findDeletedFileMentions(rel, text));
  }
  return errors;
}
