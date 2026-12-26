// Fork-owned pure helpers for caret-aware slash/skill completion in ChatInput.
// Pi SDK only expands /command and /skill:name at index 0 followed by an ASCII
// space, so mid-text "/" triggers open the palette and move the chosen command
// to the start of the message while preserving the user's drafted text.

export interface SlashQueryMatch {
  /** Index of the "/" character in the text */
  start: number;
  /** Exclusive end index of the "/query" token (caret position) */
  end: number;
  /** Lowercase text typed after "/" (may be empty) */
  query: string;
  /** True when the "/" token starts the input (index 0, or leading whitespace in cloudComposer) */
  atStart: boolean;
}

export interface SlashCompletionResult {
  value: string;
  cursor: number;
}

// Characters that can immediately precede a mid-text "/" trigger:
// whitespace, CJK scripts (so Chinese/Japanese/Korean users do not need to type
// a space before "/"), and CJK/fullwidth punctuation (excluding fullwidth
// digits U+FF10..U+FF19 and fullwidth solidus U+FF0F).
const SLASH_TRIGGER_BEFORE_RE =
  /[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3001-\u303F\uFF01-\uFF0E\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65“”‘’]/u;

/**
 * Detect a "/" command/skill token immediately before the caret.
 *
 * - In cloudComposer mode, keeps leading-only matching (optional leading
 *   whitespace, no whitespace after "/").
 * - When cursor is null (e.g. programmatic draft restore before caret activity),
 *   only matches a classic leading slash token so restoring a draft ending in
 *   "/foo" does not pop the palette unprompted.
 * - Otherwise matches "/" at index 0 or after whitespace / CJK text &
 *   punctuation, provided the surrounding non-whitespace run does not already
 *   contain "/" (avoiding URLs, POSIX paths, CJK paths like /home/用户/, and
 *   ASCII pairs like A/B or 1/2).
 */
export function extractSlashQuery(
  text: string,
  cursor: number | null,
  options?: { cloudComposer?: boolean },
): SlashQueryMatch | null {
  if (options?.cloudComposer) {
    const trimmed = text.trimStart();
    if (!trimmed.startsWith("/") || /\s/.test(trimmed.slice(1))) return null;
    const start = text.length - trimmed.length;
    return {
      start,
      end: text.length,
      query: trimmed.slice(1).toLowerCase(),
      atStart: true,
    };
  }

  if (cursor === null) {
    if (!text.startsWith("/") || /[\s/]/.test(text.slice(1))) return null;
    return {
      start: 0,
      end: text.length,
      query: text.slice(1).toLowerCase(),
      atStart: true,
    };
  }

  const pos = Math.max(0, Math.min(cursor, text.length));
  const beforeCursor = text.slice(0, pos);
  const match = /\/([^\s/]*)$/.exec(beforeCursor);
  if (!match) return null;

  const start = pos - match[0].length;
  if (start === 0) {
    return {
      start: 0,
      end: pos,
      query: match[1].toLowerCase(),
      atStart: true,
    };
  }

  const prevChar = beforeCursor[start - 1];
  if (!SLASH_TRIGGER_BEFORE_RE.test(prevChar)) return null;

  // Avoid triggering on subsequent slashes inside a path or chained token such
  // as "/home/用户/" or "前端/后端/".
  if (!/\s/.test(prevChar)) {
    const runMatch = /[^\s]+$/.exec(beforeCursor.slice(0, start));
    if (runMatch && runMatch[0].includes("/")) return null;
  }

  return {
    start,
    end: pos,
    query: match[1].toLowerCase(),
    atStart: false,
  };
}

/**
 * Apply a selected slash command or skill while keeping Pi SDK compatibility.
 *
 * Pi parses /command and /skill:name only at index 0 up to the first ASCII
 * space (" "). For a leading match, replaces the token in place and ensures a
 * trailing ASCII space. For a mid-text match, removes the typed "/query" token
 * (collapsing a redundant separator) and prepends "/command " to the start of
 * the message — or replaces an existing leading known command — while keeping
 * the caret at the user's editing position.
 */
export function applySlashCompletion(
  value: string,
  match: SlashQueryMatch,
  commandName: string,
  knownCommandNames?: ReadonlySet<string>,
): SlashCompletionResult {
  const commandToken = `/${commandName}`;

  if (match.atStart) {
    const after = value.slice(match.end);
    if (after.startsWith(" ")) {
      return {
        value: `${commandToken}${after}`,
        cursor: commandToken.length + 1,
      };
    }
    return {
      value: `${commandToken} ${after}`,
      cursor: commandToken.length + 1,
    };
  }

  let before = value.slice(0, match.start);
  let after = value.slice(match.end);

  if (after.length === 0) {
    // Strip at most one separator that introduced the trailing "/query".
    if (/[ \t\n]$/.test(before)) {
      before = before.slice(0, -1);
    }
  } else if (/[ \t]$/.test(before) && /^[ \t]/.test(after)) {
    // Avoid leaving a double space when removing a mid-sentence "/query".
    after = after.slice(1);
  }

  const body = before + after;
  const bodyCursor = before.length;
  const leadingWsLen = body.length - body.trimStart().length;
  const trimmedBody = body.slice(leadingWsLen);
  const adjustedBodyCursor = Math.max(0, bodyCursor - leadingWsLen);

  if (trimmedBody.length === 0) {
    return {
      value: `${commandToken} `,
      cursor: commandToken.length + 1,
    };
  }

  // If the message already starts with a known slash command, replace it so Pi
  // does not end up with two leading commands (only the first would run).
  const existing = /^\/([^\s/]+)(?= |\n|$)/.exec(trimmedBody);
  if (existing && knownCommandNames?.has(existing[1].toLowerCase())) {
    const rest = trimmedBody.slice(existing[0].length);
    if (rest.length === 0) {
      return {
        value: `${commandToken} `,
        cursor: commandToken.length + 1,
      };
    }
    if (rest.startsWith(" ")) {
      const delta = commandToken.length - existing[0].length;
      const cursor = adjustedBodyCursor <= existing[0].length
        ? commandToken.length + 1
        : adjustedBodyCursor + delta;
      return {
        value: `${commandToken}${rest}`,
        cursor,
      };
    }
    // Rest starts with "\n"; insert an ASCII space so Pi SDK splits the command.
    const delta = commandToken.length + 1 - existing[0].length;
    const cursor = adjustedBodyCursor <= existing[0].length
      ? commandToken.length + 1
      : adjustedBodyCursor + delta;
    return {
      value: `${commandToken} ${rest}`,
      cursor,
    };
  }

  const prefix = `${commandToken} `;
  return {
    value: `${prefix}${trimmedBody}`,
    cursor: prefix.length + adjustedBodyCursor,
  };
}
