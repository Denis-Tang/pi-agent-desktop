# Pi Agent (Stable, local-only) — Development Guide

> **Read [RULES.md](RULES.md) first.** Branch from `origin/stable`, open PRs with `--base stable`, never against `main`.

## Edition Scope

This branch is **Pi Agent (Stable, local-only)** (`Pi Agent`, `com.abcwyc.pi-agent`, `pi-agent-desktop.exe`, profile `~/.pi/agent` or inherited `PI_CODING_AGENT_DIR`), and is the only line allowed to publish GitHub `Latest` + signed `latest.json`. Keep local projects, drafts, and standalone chats; **do not** load remote workspaces, SSH/USB, Worker, Swarm, LAN, or Relay, never promote `app/api/_*` back into public routes, and never prune or reinterpret legacy remote records. Leave `Pi Agent Studio` (`~/.pi-studio/agent`) and `Pi Agent Beta` (`~/.pi-beta/agent`) untouched. Upgrade and release runbook: [FORK.md](FORK.md).

## Commands & Environment Traps

- Dev: `npm run dev` (`30141`) · Typecheck: `node_modules/.bin/tsc --noEmit` · Lint: `npm run lint` · Tests: `npm test` · Release check: `npm run release:verify -- --local`.
- **Never run `next build` while `npm run dev` runs** (corrupts `.next/`). For an isolated production build or E2E beside dev: `PI_WEB_DESKTOP_BUILD=1 node_modules/next/dist/bin/next build --webpack`, then `E2E_SERVER_MODE=start PI_WEB_DESKTOP_BUILD=1 node e2e/run.mjs`.
- **Builds inside Pi Desktop's shell fail** unless `__NEXT_PRIVATE_ORIGIN` and `__NEXT_PRIVATE_STANDALONE_CONFIG` are unset (and `NODE_ENV` is not forced to `production`).
- Run `npm run sync` only on `main` (`scripts/sync-main.mjs` rejects `stable`).
- **Upgrading pi / Tauri**: install every `@earendil-works/*` package `--save-exact`, then run `npm run desktop:prepare && npm run desktop:verify`. Keep `tauri-plugin-*` crates and `@tauri-apps/plugin-*` on the same minor (fix drift in `src-tauri/Cargo.lock`, never pin npm down).
- Keep the Next.js managed block at the bottom intact (`next dev` re-appends it).

## Core Principles & Merge Rules

- **Scope & parity**: light wrapper around pi, not an IDE ([CONTRIBUTING.md](CONTRIBUTING.md)). Pi CLI extensions must behave identically; fix display gaps in the web client, never add pi-web-only fields to `ctx.ui.*` or `extension_ui_request`.
- **Branching**: **Fork** writes a new `.jsonl` (`parentSession`); **in-session branch** calls `navigate_tree` in the same file. Never fork via `AgentSession.fork()` (mutates the live wrapper).
- **Upstream merges & sentinels**: `agegr/pi-web` owns SDK adaptation; fork overrides live in dedicated modules. When a guard (`scripts/hard-rules.test.mjs`, `components/fork-extractions.test.mjs`, `scripts/deleted-upstream-files.test.mjs`, `scripts/upstream-css-baseline.test.mjs`, `scripts/agent-docs.test.mjs`, `lib/stable-session-boundary.test.mjs`) fails, **restore the guarded behavior or deletion**—never weaken the test. Declined upstream UI stays declined (sidebar explorer panes, `ChatMinimap`, upstream `DirectoryPicker`/`SessionSearch`, `ExtensionStatusBar`, topbar quick-buttons). Post-merge: `node scripts/upstream-css-baseline.mjs update <upstream-ref>` and `npm run drift`. Add a test before adding prose.

## UI & Styling (Mandatory)

- All fork CSS lives in `app/native-theme.css`; `app/globals.css` and `app/settings.css` stay byte-identical to upstream.
- Menus, dropdowns, pickers, and autocompletes must use `.app-menu` tokens and `components/AppSelect.tsx` (no raw `<select>` or OS-native option menus; OS file dialogs are separate). Inspect rendered desktop and narrow widths in both themes; verify with `node --test scripts/ui-menu-consistency.test.mjs` (+ `node e2e/option-controls.mjs` for shared choices).

## Topic Index (Read On Demand; `fork-*` Wins)

- Desktop, upgrades & release: [FORK](FORK.md) · [fork-desktop](docs/agents/fork-desktop.md) · [release](docs/release.md)
- Sessions & Chats: [fork-sessions](docs/agents/fork-sessions.md) · [sessions](docs/agents/sessions.md) · [side](docs/agents/side-sessions.md) · [chats](docs/agents/fork-chat-workspace.md)
- UI & settings: [fork-ui](docs/agents/fork-ui.md) · [theme](docs/native-theme.md) · [menus](docs/ui-menu-audit.md) · [settings](docs/agents/settings-ui.md)
- Models & tools: [fork-models](docs/agents/fork-models.md) · [models](docs/agents/models.md) · [fork-tools](docs/agents/fork-tools-subagents.md) · [tools](docs/agents/tools.md) · [subagents](docs/agents/subagents.md)
- Files, worktrees & security: [fork-files](docs/agents/fork-files-security.md) · [files](docs/agents/files-and-access.md)
- MCP: [runtime](docs/agents/mcp-runtime.md) · [settings](docs/agents/mcp-settings.md) · [test/auth](docs/agents/mcp-test-sign-in.md) · [add](docs/agents/mcp-add.md)
- Runtime features: [artifacts](docs/agents/artifacts.md) · [terminal](docs/terminal.md) · [scheduled](docs/agents/scheduled-tasks.md) · [platform](docs/agents/client-platform.md)
- Merge history: [ownership](docs/ownership-boundaries.md) · [history](docs/merge-history.md)

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
