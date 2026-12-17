# Pi Agent

**English** | [简体中文](./README.zh-CN.md)

`pi-agent-desktop` is a Windows desktop fork of Pi Agent. It packages the agent capabilities of [pi](https://github.com/earendil-works/pi) into a standalone, installable application.

## Features

- Browse and resume past Pi sessions by project, without digging through terminal history or `.jsonl` files.
- Talk to the agent in real time inside a desktop window, with thinking, tool calls, context usage, cost, and compaction state all visible.
- Continue from any earlier message as a branch, or fork the conversation into an independent session.
- Manage models, OAuth/API keys, custom model configuration, skills, and plugins.
- Switch Git worktrees from the sidebar and browse project files.
- Scheduled tasks: run a saved prompt in a new session on a schedule (hourly, daily, weekly, a custom cron expression, or once). They run while the app is open, even with its window hidden, default to read-only tools, catch up once after a sleep, and notify you when a run succeeds or fails.
- Preview source code, diffs, Markdown, images, audio, PDF, and DOCX files.
- Dark mode, automatic session naming, a completion sound, and restored run state.
- A daily check of the latest stable `pi-agent-desktop` GitHub Release, with an in-app notice only when the installed app is older.
- One upgrade button installs a complete, signed new build of Pi Agent and restarts automatically.

![Pi Agent light mode](./docs/screenshots/pi-agent-light.webp)

![Pi Agent dark mode](./docs/screenshots/pi-agent-dark.webp)

**[Download Pi Agent for Windows x64](https://github.com/Denis-Tang/pi-agent-desktop/releases)**

## Installation And Usage

Run the NSIS installer from a `desktop-v*` release of this fork. It includes Node.js, the local server and the Pi SDK. Install the Pi CLI separately if you need it in a terminal.

### Use Existing Pi Data

Pi Agent reads Pi's local data directory by default:

```text
~/.pi/agent/
```

Sessions normally live under:

```text
~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl
```

If you have used Pi on this machine before, the app picks up your existing sessions, models, and authentication after installation. Set `PI_CODING_AGENT_DIR` to point at a different Pi agent data directory.

Model keys and session data stay on your machine. The file-browsing API only allows access to the current session, the selected project, and explicitly authorized working directories.

## Update Checks And Upgrades

The app checks [Denis-Tang/pi-agent-desktop](https://github.com/Denis-Tang/pi-agent-desktop/releases) daily for the latest stable release. Settings upgrades the complete signed desktop app. See [FORK.md](./FORK.md) for versioning and signing requirements.

## HTTP Proxy

Turn on **Settings › General › Network proxy** and enter an address such as `http://127.0.0.1:7890` to send this app's outbound requests through an HTTP(S) proxy: model APIs, model lists, sign-in, update checks, and commands the agent or a terminal starts afterwards. Other apps keep their direct connection, so no TUN mode is needed. The change applies immediately; `localhost` and `127.0.0.1` always bypass the proxy, and **Test connection** reports whether the proxy works. The setting is stored in `~/.pi/agent/pi-web/settings.json` (`networkProxy`).

When the switch is off, the standard `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` environment variables still apply, then `httpProxy` from pi's `settings.json`. For example, when starting the dev server from a terminal:

```bash
HTTP_PROXY=http://127.0.0.1:7890 \
HTTPS_PROXY=http://127.0.0.1:7890 \
NO_PROXY=localhost,127.0.0.1 \
npm run dev
```

## Error Reports And Usage Data

**Off by default, with no built-in receiver.** Set `PI_WEB_TELEMETRY_URL` to the full HTTPS receiver URL including its path before starting the server, then enable **Settings › General › Privacy › Send error reports and usage data**. HTTP is allowed only on loopback. Without a valid URL the app collects and queues nothing and sends no previously saved reports.

When enabled, the app sends the following data for completed days to your configured receiver.

- **Errors** the app did not catch, on the server and in the page: error type, the first line of the message, stack frames, where it happened (a route pattern or page name), and how often and when (first and last time) it occurred that day. Paths are cut to the app's own files (`node_modules/…`, `.next/…`, `<app>/…`); every other path, the home directory, URL queries, email addresses and anything that looks like a key or token is replaced before the report is stored.
- **Feature counts** per day, such as `cmd.prompt: 12`, `session.new.project: 2`, `page.tasks: 1` or `settings.mcp: 1`.
- A random install ID (generated on this computer, not tied to any account or device serial), the app version, the OS and CPU architecture, and whether it is the desktop app or a web server.

Reports have no fields for conversations, files or keys. Use a trusted receiver, which can see the connection’s source IP address.

Waiting reports are kept in `~/.pi/agent/pi-web/telemetry.json` (14 days at most). Turning the switch off deletes them. Setting `DO_NOT_TRACK=1` or `PI_WEB_TELEMETRY=0` in the environment turns it off for that machine; it is also off under `CI`.

## Local Development

### Requirements

- macOS 11+ (Apple Silicon or Intel), Windows 10/11 x64, or Linux x64 with WebKitGTK 4.1 and GTK 3
- Node.js 22 (recommended)
- npm
- Rust 1.85+
- macOS: Xcode Command Line Tools
- Windows: Microsoft C++ Build Tools and WebView2
- Linux: GTK/WebKitGTK development packages

### Start The Web Dev Server

```bash
npm install
npm run dev
```

The dev server runs at [http://localhost:30141](http://localhost:30141) and does not open a browser. `npm run web` starts the same loopback server and opens `http://127.0.0.1:30141` in the desktop browser after it is ready. From WSL that is the Windows browser. See [Web profile](./docs/web-profile.md).

Do not run `next build` or `npm run build` during normal development. They write into `.next/` and can disrupt a running dev server; production builds are done by the desktop preparation script or by CI.

### Network Exposure (LAN)

`npm run dev` and `npm start` listen on `127.0.0.1` only. `npm run dev:lan`, `npm run start:lan` and `pi-web -H 0.0.0.0` listen on every interface. Pi Agent can run shell commands (the terminal tab and the agent's own tools) and read files as you, so **anyone who can reach the port gets the same access**. Before using a LAN mode, set a password:

```bash
PI_WEB_PASSWORD='choose-a-long-passphrase' npm run dev:lan
```

With `PI_WEB_PASSWORD` set, the browser asks for it on first visit and failed attempts are throttled. The connection is still plain HTTP, so put it behind HTTPS or a trusted VPN, and use `PI_WEB_ALLOWED_HOSTS` (comma-separated) to allow a DNS name other than an IP address. Without a password the launcher refuses to listen beyond loopback; on a network you trust, `PI_WEB_ALLOW_UNAUTHENTICATED=1` starts it anyway with a warning. The packaged desktop app is unaffected: it binds to loopback and authenticates the WebView with a per-process token.

### Start Desktop Dev Mode

```bash
npm run desktop:dev
```

This starts the existing Next.js dev server and opens it in a native Tauri window, without producing an installer.

### Common Checks

```bash
# Node tests (identical to the CI sync gate, including components/ tests)
npm test

# TypeScript
node_modules/.bin/tsc --noEmit

# ESLint and the branding protection test
npm run lint

# Divergence from pi-web upstream, split into "styling" and "structural" changes
npm run drift

# Rust/Tauri
cargo fmt --check --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings

# Verify the bundled components match the latest stable releases
npm run release:verify
```

`release:verify` reaches GitHub and requires the bundled `pi` and `pi-web` to match their latest stable releases exactly, while also checking the component manifest against the actual dependencies.

## Desktop Packaging

```bash
npm run desktop:build
```

The desktop build:

1. Generates the Next.js standalone server in an isolated directory.
2. Bundles the Node.js runtime for the current architecture.
3. Places the server and runtime into the app as Tauri resources.
4. Produces `.app`, `.dmg`, and updater artifacts for Apple Silicon and Intel Macs; an NSIS `-setup.exe` plus updater artifacts on Windows x64; and a `.deb` package on Linux x64.

On Linux, the package requires a WebKitGTK 4.1 runtime and GTK 3. It includes the Node.js runtime, so users do not need to install Node.js separately.

## Upstream Sync And Releases

Review the [ownership boundaries](./docs/ownership-boundaries.md) when merging upstream. This fork builds the signed Windows installer locally and uses the `desktop-v*` channel. Upstream release jobs are restricted to their own repository. See [FORK.md](./FORK.md).

## Project Structure

```text
app/
  api/                  Next.js APIs: agent, sessions, models, files, update checks
components/             Pages, chat, sidebar, settings, and version notices
hooks/                  Client state: session streams, audio, drag and drop, theme
lib/                    AgentSession, HTTP proxy, session reading, file security, upgrade logic
scripts/                Desktop packaging, component version sync, release verification
src-tauri/
  capabilities/         Tauri permission configuration
  resources/            Desktop resources and the component version manifest
  src/                  Desktop window, local server, and updater registration
.github/workflows/      Component sync and desktop release automation
instrumentation.ts     Next.js server-side HTTP proxy initialization
```

## Related Documents

- [Ownership boundaries](./docs/ownership-boundaries.md) — the split with `pi-web` upstream, the rules for editing shared files, and how the automated sync decides
- [Desktop updates and releases](./docs/desktop-updates.md)
- [Git worktrees](./docs/worktrees.md)
- [Pi session and project architecture](./AGENTS.md)

## Credits And License

The desktop integration of Pi Agent is provided by `pi-agent-desktop`; the core capabilities and the web interface come from [earendil-works/pi](https://github.com/earendil-works/pi) and [agegr/pi-web](https://github.com/agegr/pi-web) respectively. Thanks to those projects and their contributors.

Code in the root of this repository is under the MIT License in [`LICENSE`](./LICENSE). The code and dependencies of the three component projects remain subject to the licenses of their own repositories; keep the corresponding copyright and license notices when copying, modifying, or redistributing.
