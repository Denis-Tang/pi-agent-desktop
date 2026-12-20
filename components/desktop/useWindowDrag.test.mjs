import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the native deep drag listener gets mouse-down without a lazy React drag handler", () => {
  // Tauri handles nested titles and excludes interactive descendants itself.
  const shell = source("../AppShell.tsx");
  const sidebar = source("../SessionSidebar.tsx");
  assert.equal(shell.match(/\.\.\.desktopChrome\.dragRegionProps/g)?.length, 2);
  assert.match(sidebar, /data-tauri-drag-region=\{desktopPlatform \? "deep"/);
  assert.match(sidebar, /sidebar-search-wrap[^>]*data-tauri-drag-region=\{desktopPlatform \? "false"/);
  assert.doesNotMatch(shell + sidebar + source("../../lib/desktop-window.ts"), /useWindowDrag|\.startDragging\(/);
});
