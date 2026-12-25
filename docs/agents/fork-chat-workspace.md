# Non-project chats — fork notes

Chats are a first-class sidebar section beside Projects, but not a second
session system. They reuse the existing `SessionInfo`, JSONL, SSE, fork, search,
running-state, and persistence paths. Each new chat is a standalone agent with
its own working folder. Older sessions in the shared cwd keep their restricted policy.

## Workspace identity

- `lib/chat-workspace.ts` owns `~/.pi/agent/chats` (derived from `getAgentDir()`), the
  **chat root**. The root is not a chat's cwd: it is what a brand-new chat is *requested*
  with. `startRpcSession()` swaps it for `createChatFolder()`
  (`~/.pi/agent/chats/YYYYMMDD-HHMMSS-xxxxxxxx`, private, unique) before the session exists,
  so the browser never builds a chat's path.
- `isChatWorkspacePath()` is true for the root, for a direct child of the root
  (`isChatFolderPath()`, a chat that owns a folder) and for the **legacy** shared cwd
  `~/.pi/agent/chat-workspace` (`isLegacyChatWorkspacePath()`, chats made before folders).
  Legacy chats keep their original policy (below); they are never migrated.
- `ensureChatCwd()` recreates a chat's folder (or the legacy cwd) when an existing chat
  starts; `pruneEmptyChatFolders()` (hourly, from `GET /api/sessions`) removes folders that
  stayed empty for a day and that no session points at: composers that prepared a chat to
  load its commands and never sent anything.
- `GET /api/chat-workspace` creates and returns the root. `GET /api/sessions` also returns it
  as `chatWorkspaceCwd`, so the sidebar and shell share one server-owned answer for "new chat".
- `attachSessionProjectInfo()` in `lib/session-reader.ts` sets `workspaceKind: "chat"`
  (plus `chatFolder: true` for a chat with its own folder) and removes `projectRoot`,
  `projectKey`, `branch`, and `isWorktree`. Project sessions receive `workspaceKind: "project"`.
- `POST /api/cwd/validate` recognizes the root, a chat folder and the legacy cwd and returns
  the same server identity instead of treating them as a project.

The browser must never construct or compare a chat path by string derivation. It uses
`workspaceKind`, `chatFolder`, the `/api/chat-workspace` answer, or the `chatWorkspaceCwd`
returned by `/api/sessions`.

## UI boundaries

- `components/SessionSidebar.tsx` renders Chats above Projects, five session
  families at a time with "Show more", and keeps the section available when
  there are no projects.
- Chats never enter `groupByProject()`, recent projects, project pickers,
  worktree lookup, project trust, terminals, or Scheduled's project roots. The right
  panel is theirs only as a viewer of their own folder (see "Files on this computer").
- `AppShell` closes and suppresses project-only chrome while a chat is active.
  The window title and topbar subtitle never expose the hidden cwd.
- A legacy chat's `read` guard places a path with `resolvePiToolPath()` (`lib/pi-tool-path.ts`), which
  mirrors what pi's file tools open (`file://` URLs, a kept leading `@`, other spellings of a name). Any
  difference is a way out; its test runs the real tools, so re-check it after an SDK bump.
- `ChatInput` hides `@` file completions and `#` session mentions. Folder chats
  accept `!` and `!!` commands under the same attachment rules as projects.
  The run menu offers "Show chat folder" after the server returns the folder.
  Desktop uses `revealItemInDirNative`. The browser posts only the session id
  to `/api/chat-folder/reveal`, a local-only action on the server's screen.
- The Chats header is a fold toggle like a project row: its title folds the section,
  the hover-only "…" (collapse / expand) and "+" sit in `.sidebar-project-tree-tools`,
  and the fold plus the number of extra pages persist (`collapsedChats`,
  `chatSessionPages`). Folding drops the extra pages, so unfolding shows five again;
  every "Show more" adds five. A search ignores the fold.

- Chats can be pinned and archived from the row menu (`lib/chat-groups.ts`). Pinned chats
  come first (a pin mark on the row), the rest by recency; there are no Today / This week
  headings because every row already shows its relative time. The +5 paging runs over that
  whole order. Archived chats leave the list (a search still finds them) and sit behind
  "Show archived (N)" with an Unarchive entry. Pin and archive persist server-side in
  `<agentDir>/pi-web-session-state.json` via `/api/sessions/ui-state` (never in `localStorage`;
  see `docs/agents/fork-ui.md`), keyed by the chat's root session id.

## Settings › General › Chats

`lib/chat-settings.ts` stores chat preferences in the `chats` block of
`pi-web/settings.json`. It holds the model, reasoning level, instructions (8000
characters) and extra tools for legacy chats. Unset choices follow global defaults.
The Settings panel imports its constants from `lib/chat-settings-shared.ts`.

- A brand-new chat starts on the chosen model (only while it is still enabled) and level;
  an explicit pick for that session wins. `startRpcSession()` applies it for chats with no
  messages, and `GET /api/models` applies the same for the hidden cwd, so the composer
  shows what will start. Saving invalidates the model cache.
- The instructions are re-read on every run and sent as an `instructions` prompt section,
  so an edit applies to the next prompt. They never reach project sessions.
- `PUT /api/chat-settings` validates the patch (`validateChatSettingsPatch`) and rejects
  untrusted origins like the artifacts switch.

## Session policy

`lib/session-policy.ts` distinguishes `chat`, `legacy-chat`, `project` and the project
preset `chat-only`. `POST /api/agent/new` ignores tool presets for chats. Its
`ensure_session` reply carries `chatFolderCwd` so the first submission can promote
the draft with the actual cwd and `chatFolder: true` before the sidebar refreshes.
`startRpcSession()` derives permissions from the session cwd every time. A stale
tool selection in a chat has no effect. Chats reject `set_tools`.

### Standalone agents

Every chat with its own folder runs with the permissions of the server account.
The folder is the default for relative paths. File tools can read and write outside it.
(On Stable, remote relay, Tailscale, and LAN access are disabled; remote chat access is Beta-only.)
The file browsing routes and local window actions keep their separate access checks.

- `lib/rpc-manager.ts` shares project shell extensions, shell preference, built-in
  subagent registration and third-party extension precedence with standalone agents.
  Startup and tree navigation restore the full coding tools even when an older transcript
  omitted the shell. The built-in subagent switch and profile settings still apply.
- `lib/chat-workspace-policy.ts` supplies the full-access chat preamble, date, instructions
  and cwd. The folder chat registers no tool guard. MCP tools may write.
- `chatContextOptions` disables ancestor discovery and reads only the first Pi context
  file in the agent directory in SDK priority order. Reload reads it again. Neither
  the folder itself nor directories above it contribute local instructions.
- `lib/subagent-runtime.ts` creates children in the parent's folder. Worktree isolation
  requires a project. On reopen, the stored resource snapshot selects tools, extensions,
  skills and prompt mode before chat defaults apply. Append mode loads global context.
  Exact-prompt profiles load none. Background results use the same parent notification
  path as projects.

### Legacy chats

The shared `chat-workspace` cwd stays hidden from the prompt. No context files, shell
commands or delegation extensions load. The server filters active tools at startup,
reload, tree navigation and each run, and guards nested tool calls. Legacy chats keep
skills, web tools, Code mode, tool search and read-only MCP calls. Settings › Chats
can explicitly allow extra extension or MCP tools in these chats, including MCP writes.
Blocked coding tools remain blocked. On a LAN listener named-file reads and saving
to Downloads stay disabled.

- **Reading a named path.** `ChatFileGrants` collects the paths in the user's own messages
  (`extractUserNamedPaths`: absolute, `~/`, `file://`, Windows drive paths; bare, or quoted
  when they contain spaces) from `before_agent_start` events of type `user` and, once per
  reopened chat, from the transcript's user messages. Tool results, web pages and the
  model's own text never grant anything, and neither does an attached file: its
  `<attached_file>` block is cut out (`splitAttachedFiles`) before the scan, because its text
  is someone else's. A grant is a candidate: at read time it must resolve (through
  `realpath`) to the requested existing regular file. Credentials and keys are never
  readable even when named (`isSensitivePath`: `~/.ssh`, `~/.aws`, `~/.gnupg`,
  `.netrc`/`.npmrc`, Pi's own `*.json` settings and keys). A named path is read-only.
- **Legacy chats only: `save_to_downloads`.** (`lib/chat-downloads-tool.ts`) a bare file name
  written into Downloads without replacing anything, up to 8 MB; its result renders as a
  `SavedFileCard` (kept so old transcripts still show the card) with "Show in folder"
  (`POST /api/chat-downloads/reveal`). It saves without asking (the old
  `chats.confirmSave` switch was removed). A chat with a folder does not get this tool.

## Text attachments

A picked or dropped text file (`lib/chat-attachments.ts`: text/code/data extensions, 256 KB
each, 512 KB and five files per message, UTF-8 without NUL) becomes a chip in the composer
and travels inside the message as an `<attached_file name="...">` block appended after the
typed text, so the model always has it. `MessageView` renders those blocks as expandable
chips (`AttachedFileList`), `attachmentAwareTitle()` keeps them out of session titles, and
the session scanner uses it for `firstMessage`. Images keep their own path. A Word `.docx`
is read as plain text by `POST /api/chat-attachments/extract` (mammoth, body-only, 10 MB in,
the same 256 KB of text out) and then attached like any text file. PDF and other Office
files are rejected with a message; a PDF needs a parser dependency.

In the full composer (projects and chats), a single paste of at least 2,000 UTF-16
code units becomes a `Pasted text.txt` attachment. It keeps the clipboard's plain text
and the textarea's existing value/selection; repeat names get a numbered suffix.
The same byte/count limits apply, and rejection leaves the textarea untouched with
an inline reason. Compact text-only composers keep normal paste behavior. File
chips can preview their contents or insert them at the textarea selection as text.
The attachment uses the existing draft/send/restore protocol; it still consumes
model context. At send admission, `useAgentSession` parses the attached-file
blocks as well as image attachments before classifying `!` / `!!` shell input:
a message with a text attachment goes to the model unchanged, even if its typed
text starts with `!`. Ordinary attachment-free shell commands retain their prior
behavior. On the server, file-bearing submissions use the SDK's
`expandPromptTemplates: false` option, so `/extension`, `/skill:*` and prompt
templates remain literal model input. This applies to direct prompts, outbox
send-now/automatic deliveries, legacy steer/follow-up commands and compaction
replay; attachment-free commands retain normal SDK dispatch. Input hooks still
run. `hooks/useAgentSession.attachment-admission.test.mjs` executes the real
send-admission prefix to verify that no shell invocation receives file payloads;
`lib/rpc-manager-attached-prompts.test.mjs` exercises wrapper admission through
the actual SDK command dispatcher without contacting a model. `PLAYWRIGHT_CHANNEL=chrome node e2e/long-paste.mjs` covers the browser
flow, checks real light/dark palette changes, and asserts no horizontal overflow
or clipped attachment actions at 1200/390/320px. It writes screenshots to
`test-results/long-paste/`.

A chat with a folder also keeps a copy of each text attachment in
`<folder>/attachments/` (`lib/chat-attachment-files.ts`, called from the `prompt` command of
the wrapper): a file with the same name and content is not saved twice, a taken name gets
` (1)`, a name that is hidden, has a path or a program extension is made safe. The copy never
fails a send. Only inline text reaches that folder. In Stable, the composer picker, paste and drop attach files to the draft in both project and standalone chats, rather than importing them into the project root. Binary documents and ZIPs use local temporary copies (`POST /api/chat-attachments/archive`); the model receives a local tool-readable reference, not inline binary data. The OS may clean up temporary files. A dropped directory is packed client-side before upload; existing ZIPs are not re-packed. Explorer uploads are separate.

## Continue in a project

`POST /api/sessions/[id]/continue-in-project { cwd }` (row menu "Continue in project…",
chats only) copies the chat with `SessionManager.forkFrom()` into a new session in the
chosen project and leaves the chat alone. The copy drops the chat's system messages
(they declare the chat's tool loadout, which pi would restore) and records a cleared
tool selection, so the project session builds its own prompt and default tools. Files in
the chat folder stay there. The sidebar uses `chatFolder` from the response to show
their location. A chat that is still running is refused.

## Deleting and forking

Deleting a chat that owns a folder asks in a dialog ("Also move the chat's folder to the
Trash", on by default): `DELETE /api/sessions/[id]?chatFolder=trash`. The folder goes to the
system Trash (`lib/trash.ts`: `~/.Trash` on macOS, the XDG Trash on Linux, an app-owned
`chats-trash` elsewhere) and only when no other session still uses it. A fork of a chat
shares its parent's folder, so deleting one of them keeps the folder. Archiving keeps it.

## Tests

- `lib/chat-workspace.test.mjs` covers path ownership (root, folder, legacy), folder
  creation, `ensureChatCwd` and pruning. `lib/trash.test.mjs` and
  `lib/chat-attachment-files.test.mjs` cover Trash and attachment handling.
- `lib/chat-unlock.test.mjs` runs SDK tool calls on an isolated folder, exercises old
  session entries and checks delegation on a simulated LAN listener.
  `lib/subagent-context-files.integration.test.mjs` checks child profiles, global
  instructions and completion reporting across a reopen.
- `lib/chat-groups.test.mjs`, `lib/chat-settings.test.mjs` and `lib/session-policy.test.mjs`
  cover pin ordering, the settings block and the policy derivation.
- `lib/chat-workspace-policy.test.mjs` covers full access, legacy guards, MCP,
  tool selection and prompt sections. `lib/chat-attachments.test.mjs` covers the
  text-attachment round trip.
- `components/AppShell.chat-workspace.test.mjs` pins server-provided
  classification and project-workbench suppression.
- `components/SessionSidebar.test.mjs` and the session-search tests pin the
  Chats section, project separation, pagination, and path-safe search labels.
