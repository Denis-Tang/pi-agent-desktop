// Upstream (agegr/pi-web) files this fork deleted: modules its own components
// never imported, browser checks written for upstream UI the fork replaced, and
// the GitHub Pages demo. Shared by the filesystem resurrection test and the
// agent-doc drift guard so both read the same inventory.
export const DELETED_UPSTREAM_FILES = [
  "demo",
  ".github/workflows/demo-pages.yml",
  "lib/markdown-blocks.ts",
  "lib/highlight-queue.ts",
  "hooks/useStreamingSelector.ts",
  "lib/turn-duration.ts",
  "lib/turn-views.ts",
  "lib/stream-token-rate.ts",
  "lib/favicon-badge.ts",
  "lib/page-debug.ts",
  "lib/session-tree.ts",
  "lib/session-links.ts",
  "lib/project-groups.ts",
  "lib/file-tree-expansion.ts",
  "lib/minimap-preview-lock.ts",
  "lib/notice-text.ts",
  "lib/session-stats-format.ts",
  "hooks/useSidebarMotion.ts",
  "hooks/useFilesPlacement.ts",
  "components/side-tab-state.ts",
  "components/PiWebTitle.tsx",
  "e2e/model-context.mjs",
  "e2e/model-discovery.mjs",
  "e2e/model-order.mjs",
  "e2e/model-selector.mjs",
  "e2e/session-navigation.mjs",
  "e2e/project-navigation.mjs",
  "e2e/streaming-metrics.mjs",
  // One stream carries every terminal (app/api/terminal/events, lib/terminal-stream.ts).
  "app/api/terminal/[id]/events/route.ts",
];
