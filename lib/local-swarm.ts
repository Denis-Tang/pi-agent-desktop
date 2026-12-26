import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  defineTool,
  getAgentDir,
  initTheme,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type InlineExtension,
  type ModelRuntime,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isChatFolderPath } from "./chat-workspace";
import { chatContextOptions } from "./chat-workspace-policy";
import { isReadOnlySelection, isWriteCapableTool } from "./mcp-read-only-policy";
import type { AgentSessionLike } from "./pi-types";
import { resolveShellTools } from "./powershell-settings";
import {
  createProjectCommandShellExtensions,
  preferUserProjectCommandExtensions,
} from "./project-command-env";
import { getProjectTrustStatus } from "./project-trust";
import { readSessionToolSelection } from "./session-tool-selection";
import { parseSubagentModel } from "./subagent-runtime";
import {
  SUBAGENT_META_TYPE,
  SUBAGENT_RESULT_TYPE,
  SUBAGENT_STATUS_TYPE,
  subagentToolOptions,
  type SubagentMetadata,
} from "./subagents";
import { addWorktree, removeWorktree } from "./worktree";

// Built-in local-only multi-agent swarm runtime for Pi Agent Desktop (Stable).
// Mirrors Antigravity's /swarm workflow using local Pi SDK sessions, a shared
// message board with @name / @coordinator / @all mentions, and optional git
// worktree isolation (`workspace: "share"`) for concurrent editing workers.

export const SWARM_TOOL_NAME = "swarm";
export const SWARM_BOARD_TOOL_NAME = "swarm_board";
export const SWARM_BOARD_NOTIFICATION_TYPE = "pi-web:swarm-board";

export const SWARM_COORDINATOR_NAME = "coordinator";
export const SWARM_MAX_LIVE_WORKERS = 20;
export const SWARM_MAX_BOARD_POSTS = 200;
export const SWARM_MAX_POST_LENGTH = 8_000;
export const SWARM_MAX_WORKER_TURNS = 24;
export const SWARM_FORK_CONTEXT_LIMIT = 24_000;

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const MENTION_RE = /(?:^|[^\w@])@([a-z0-9][a-z0-9_-]*)(?![\w-])/gi;
const COORDINATOR_NOTIFY_DEBOUNCE_MS = 25;
const PARENT_IDLE_POLL_MS = 150;
const AUTO_REPORT_LIMIT = 2_000;
const DEFAULT_WORKER_TOOLS = ["read", "write", "edit", "bash", "lookup"] as const;
const READ_ONLY_WORKER_TOOLS = ["read", "lookup"] as const;

export type SwarmWorkspaceMode = "inherit" | "share";
export type SwarmMemberState = "working" | "waiting" | "killed";

export interface SwarmBoardPost {
  seq: number;
  from: string;
  text: string;
  timestamp: string;
  mentions: string[];
}

export interface SwarmMemberSnapshot {
  name: string;
  owner: string;
  model: string;
  workspace: SwarmWorkspaceMode;
  cwd: string;
  branch?: string;
  sessionId?: string;
  state: SwarmMemberState;
  turns: number;
  lastError?: string;
}

export interface SwarmSnapshot {
  sessionId: string;
  active: boolean;
  title: string;
  coordinatorModel: string;
  liveWorkers: number;
  maxLiveWorkers: number;
  members: SwarmMemberSnapshot[];
  posts: SwarmBoardPost[];
}

export interface LocalSwarmHostSession {
  readonly inner: AgentSessionLike;
  readonly sessionFile: string;
  readonly cwd: string;
  isAlive(): boolean;
  isRunning(): boolean;
  refreshBackgroundContext?(): void;
  waitUntilReady(): Promise<void>;
  shutdown?(): Promise<void>;
  destroy?(): Promise<void> | void;
}

export interface LocalSwarmWorkerHandle {
  sessionId: string;
  sessionFile?: string;
  cwd: string;
  modelLabel(): string;
  setModel(model: unknown, thinkingLevel?: ThinkingLevel): Promise<void>;
  prompt(text: string): Promise<{ status: "completed" | "aborted" | "failed"; text?: string; error?: string }>;
  abort(): Promise<void>;
  close(): Promise<void>;
  getTranscriptExcerpt(): string;
}

export interface OpenLocalSwarmWorkerRequest {
  parentSessionId: string;
  parent: LocalSwarmHostSession;
  name: string;
  owner: string;
  brief: string;
  cwd: string;
  workspace: SwarmWorkspaceMode;
  branch?: string;
  modelRef?: string;
  inheritedModel?: unknown;
  inheritedThinkingLevel?: ThinkingLevel;
  readOnly: boolean;
  toolCallId: string;
  swarmTool: ToolDefinition;
  boardTool: ToolDefinition;
}

export interface LocalSwarmDependencies {
  getSession(sessionId: string): LocalSwarmHostSession | undefined;
  registerSession(
    inner: AgentSessionLike,
    options?: { suppressCompletionNotifications?: boolean },
  ): LocalSwarmHostSession | void;
  invalidateSessionList(): void;
  /** Optional worker opener override for deterministic tests. */
  openWorker?: (request: OpenLocalSwarmWorkerRequest) => Promise<LocalSwarmWorkerHandle>;
  /** Optional worktree hooks for deterministic tests. */
  addWorktree?: (cwd: string, branch: string) => Promise<{ path: string; branch: string }>;
  removeWorktree?: (cwd: string, worktreePath: string, force?: boolean) => Promise<void>;
  /** Optional widget/UI change notifier callback per parent session. */
  onStateChange?: (parentSessionId: string, snapshot: SwarmSnapshot) => void;
}

export interface SwarmActionParams {
  action: "status" | "models" | "add" | "model" | "kill" | "title";
  name?: string;
  brief?: string;
  n?: number;
  tasks?: string[];
  model?: string;
  workspace?: SwarmWorkspaceMode;
  fork?: string;
  title?: string;
  all?: boolean;
}

export interface SwarmBoardParams {
  message?: string;
  after?: number;
}

type ToolTextResult = {
  content: Array<{ type: "text"; text: string }>;
  details: unknown;
  isError?: boolean;
};

interface ManagedWorker {
  name: string;
  owner: string;
  brief: string;
  workspace: SwarmWorkspaceMode;
  cwd: string;
  worktreeOriginCwd: string;
  worktreePath?: string;
  worktreeBranch?: string;
  modelLabel: string;
  sessionId?: string;
  state: SwarmMemberState;
  turns: number;
  lastError?: string;
  handle?: LocalSwarmWorkerHandle;
  pendingPosts: SwarmBoardPost[];
  lastReadSeq: number;
  postedDuringTurn: boolean;
  runningPromise?: Promise<void>;
  killRequested: boolean;
}

declare global {
  var __piLocalSwarms: Map<string, LocalSwarmSession> | undefined;
  var __piLocalSwarmWorkerSessions: Map<string, string> | undefined;
}

function getSwarmMap(): Map<string, LocalSwarmSession> {
  if (!globalThis.__piLocalSwarms) globalThis.__piLocalSwarms = new Map();
  return globalThis.__piLocalSwarms;
}

function getWorkerSessionOwners(): Map<string, string> {
  if (!globalThis.__piLocalSwarmWorkerSessions) globalThis.__piLocalSwarmWorkerSessions = new Map();
  return globalThis.__piLocalSwarmWorkerSessions;
}

function jsonToolResult(payload: unknown, isError = false): ToolTextResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: payload,
    ...(isError ? { isError: true } : {}),
  };
}

export function isValidSwarmWorkerName(name: string): boolean {
  if (!WORKER_NAME_RE.test(name)) return false;
  if (name === "all" || name === SWARM_COORDINATOR_NAME || name.startsWith(`${SWARM_COORDINATOR_NAME}-`)) {
    return false;
  }
  return true;
}

export function extractBoardMentions(text: string): string[] {
  const seen = new Set<string>();
  const mentions: string[] = [];
  for (const match of text.matchAll(MENTION_RE)) {
    const target = match[1].toLowerCase();
    if (!seen.has(target)) {
      seen.add(target);
      mentions.push(target);
    }
  }
  return mentions;
}

function formatModelLabel(model: unknown): string {
  if (!model || typeof model !== "object") return "default";
  const m = model as { provider?: unknown; id?: unknown };
  const provider = typeof m.provider === "string" ? m.provider : "";
  const id = typeof m.id === "string" ? m.id : "";
  if (provider && id) return `${provider}/${id}`;
  return id || "default";
}

function getModelRuntime(session: AgentSessionLike): ModelRuntime | undefined {
  return (session as unknown as { modelRuntime?: ModelRuntime }).modelRuntime;
}

function resolveSwarmModel(
  runtime: ModelRuntime | undefined,
  reference: string | undefined,
): { model: unknown; thinkingLevel?: ThinkingLevel } | undefined {
  if (!reference?.trim()) return undefined;
  if (!runtime) throw new Error("Model runtime is unavailable for model selection.");
  const trimmed = reference.trim();
  try {
    return parseSubagentModel(runtime, trimmed);
  } catch {
    // Also accept case-insensitive model display name or provider/id match.
    const lowered = trimmed.toLowerCase();
    const candidates = runtime.getModels().filter((model) => {
      const m = model as { provider?: string; id?: string; name?: string };
      return m.id?.toLowerCase() === lowered
        || `${m.provider ?? ""}/${m.id ?? ""}`.toLowerCase() === lowered
        || (typeof m.name === "string" && m.name.toLowerCase() === lowered);
    });
    if (candidates.length === 1) return { model: candidates[0] };
    if (candidates.length > 1) {
      throw new Error(`Model "${trimmed}" is ambiguous; use provider/modelId.`);
    }
    throw new Error(`Model not found: ${trimmed}`);
  }
}

async function listSwarmModels(runtime: ModelRuntime | undefined, all: boolean): Promise<Array<{ id: string; name: string; provider: string }>> {
  if (!runtime) return [];
  const models = all ? runtime.getModels() : await runtime.getAvailable();
  return models.map((model) => {
    const m = model as { provider?: string; id?: string; name?: string };
    const provider = m.provider ?? "";
    const id = m.id ?? "";
    return {
      id: provider ? `${provider}/${id}` : id,
      name: typeof m.name === "string" && m.name ? m.name : id,
      provider,
    };
  });
}

function summarizeSessionTranscript(sessionManager: { buildSessionContext?: () => { messages: unknown[] } }): string {
  const messages = sessionManager.buildSessionContext?.().messages ?? [];
  const lines: string[] = [];
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as { role?: unknown; content?: unknown };
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    let text = "";
    if (typeof msg.content === "string") {
      text = msg.content.trim();
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .map((block: { type?: unknown; text?: unknown }) => (block?.type === "text" && typeof block.text === "string" ? block.text : ""))
        .join("")
        .trim();
    }
    if (!text) continue;
    lines.push(`[${msg.role}]: ${text}`);
  }
  const joined = lines.join("\n\n");
  if (joined.length <= SWARM_FORK_CONTEXT_LIMIT) return joined;
  return `${joined.slice(-SWARM_FORK_CONTEXT_LIMIT)}\n[Earlier context truncated]`;
}

function persistWorkerSessionFile(sessionManager: SessionManager): void {
  const sessionFile = sessionManager.getSessionFile();
  const header = sessionManager.getHeader();
  if (!sessionFile || !header || existsSync(sessionFile)) return;
  const lines = [header, ...sessionManager.getEntries()].map((entry) => JSON.stringify(entry));
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(sessionFile, `${lines.join("\n")}\n`, { flag: "wx" });
  sessionManager.setSessionFile(sessionFile);
}

function sanitizeWorktreeSlug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "worker";
}

function isParentReadOnly(parent: LocalSwarmHostSession): boolean {
  if (isChatFolderPath(parent.cwd)) return false;
  const selection = readSessionToolSelection(
    parent.inner.sessionManager.getEntries() as unknown as Parameters<typeof readSessionToolSelection>[0],
  );
  return isReadOnlySelection(selection);
}

function buildWorkerSystemPrompt(options: {
  name: string;
  owner: string;
  workspace: SwarmWorkspaceMode;
  cwd: string;
  branch?: string;
  readOnly: boolean;
}): string {
  const lines = [
    `You are swarm worker "@${options.name}" (added by "@${options.owner}") collaborating on a local multi-agent swarm.`,
    `Working directory: ${options.cwd}${options.branch ? ` (isolated git worktree on branch "${options.branch}")` : " (shared with coordinator)"}.`,
    options.readOnly
      ? "This swarm is running in read-only mode; inspect files and report findings without modifying files or running shell commands."
      : options.workspace === "share"
        ? "You own an isolated git worktree copy of the repository. Make and verify your changes here, commit or summarize exact changed files/commits cleanly, and report back so the coordinator can merge your work before killing this worker."
        : "You share the repository working copy with the coordinator. Stay strictly within the scope assigned to you.",
    "",
    "Swarm collaboration rules:",
    `- Use \`${SWARM_BOARD_TOOL_NAME}\` to read recent board messages and post concise updates. Tag \`@${options.owner}\` (or \`@coordinator\`) when reporting results, blockers, or requesting review, and tag \`@<peer>\` only when asking a teammate to act.`,
    `- You may also call \`${SWARM_TOOL_NAME}\` with \`status\`, \`models\`, \`add\` (to spawn helpers for your own work), \`model\` (yourself or helpers you added), and \`kill\` (only helpers you added).`,
    "- When your current work is done, post a clear report on the board and stop your turn. You will sleep with zero token cost until someone @mentions you again.",
  ];
  return lines.join("\n");
}

function formatBoardPostsForPrompt(posts: readonly SwarmBoardPost[]): string {
  return posts.map((post) => `#${post.seq} [@${post.from}]: ${post.text}`).join("\n\n");
}

function canSteerCoordinator(parent: LocalSwarmHostSession, message: unknown): boolean {
  const stopReason = (message as { stopReason?: unknown } | undefined)?.stopReason;
  if (stopReason === "error" || stopReason === "aborted") return false;
  if (parent.inner.agent.signal?.aborted) return false;
  if (parent.inner.agent.hasQueuedMessages()) return false;
  return true;
}

async function openDefaultLocalSwarmWorker(
  request: OpenLocalSwarmWorkerRequest,
  dependencies: LocalSwarmDependencies,
): Promise<LocalSwarmWorkerHandle> {
  const parentInner = request.parent.inner as unknown as AgentSession;
  const parentModelRuntime = getModelRuntime(request.parent.inner);
  if (!parentModelRuntime) {
    throw new Error("Parent session has no model runtime for spawning swarm workers.");
  }
  const agentDir = getAgentDir();
  const chatFolder = isChatFolderPath(request.parent.cwd);
  const projectTrusted = getProjectTrustStatus(request.parent.cwd, agentDir).trusted;
  const settingsManager = SettingsManager.create(request.cwd, agentDir, { projectTrusted });

  const requestedBaseTools = request.readOnly ? [...READ_ONLY_WORKER_TOOLS] : [...DEFAULT_WORKER_TOOLS];
  const resolvedBaseTools = resolveShellTools(requestedBaseTools, settingsManager.getDefaultTools())
    .filter((tool) => !request.readOnly || !isWriteCapableTool(tool));

  const projectCommandExtensions = request.readOnly
    ? []
    : createProjectCommandShellExtensions({
        cwd: request.cwd,
        settings: settingsManager,
        tools: resolvedBaseTools,
      });

  const workerToolsExtension: InlineExtension = {
    name: `pi-web-swarm-worker-${request.name}`,
    hidden: true,
    factory: (pi: ExtensionAPI) => {
      pi.registerTool(request.swarmTool);
      pi.registerTool(request.boardTool);
    },
  };

  initTheme();
  const services = await createAgentSessionServices({
    cwd: request.cwd,
    agentDir,
    modelRuntime: parentModelRuntime,
    settingsManager,
    resourceLoaderOptions: {
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      noSkills: true,
      extensionFactories: [workerToolsExtension, ...projectCommandExtensions],
      ...(projectCommandExtensions.length > 0
        ? { extensionsOverride: preferUserProjectCommandExtensions }
        : {}),
      appendSystemPromptOverride: (base) => [
        ...base,
        buildWorkerSystemPrompt({
          name: request.name,
          owner: request.owner,
          workspace: request.workspace,
          cwd: request.cwd,
          branch: request.branch,
          readOnly: request.readOnly,
        }),
      ],
      ...(chatFolder ? chatContextOptions(agentDir) : {}),
    },
  });

  const resolvedModel = request.modelRef
    ? resolveSwarmModel(parentModelRuntime, request.modelRef)
    : undefined;
  const targetModel = (resolvedModel?.model ?? request.inheritedModel ?? parentInner.model) as AgentSession["model"];
  const targetThinking = resolvedModel?.thinkingLevel
    ?? request.inheritedThinkingLevel
    ?? (parentInner.agent.state?.thinkingLevel as ThinkingLevel | undefined);

  const sessionManager = request.parent.sessionFile
    ? SessionManager.create(request.cwd, undefined, { parentSession: request.parent.sessionFile })
    : SessionManager.inMemory(request.cwd);

  const workerSystemPrompt = buildWorkerSystemPrompt({
    name: request.name,
    owner: request.owner,
    workspace: request.workspace,
    cwd: request.cwd,
    branch: request.branch,
    readOnly: request.readOnly,
  });
  const createdAt = new Date().toISOString();
  const metadata: SubagentMetadata = {
    version: 1,
    parentSessionId: request.parentSessionId,
    parentSessionPath: request.parent.sessionFile,
    parentToolCallId: request.toolCallId,
    profile: request.name,
    description: `swarm: ${request.name}`,
    task: request.brief,
    runInBackground: true,
    createdAt,
    resourceSnapshot: {
      version: 1,
      appendSystemPrompt: [workerSystemPrompt],
      tools: [...resolvedBaseTools],
      loadSkills: false,
      loadExtensions: false,
    },
    ...(request.branch ? { worktreePath: request.cwd, worktreeBranch: request.branch } : {}),
  };
  sessionManager.appendCustomEntry(SUBAGENT_META_TYPE, metadata);
  sessionManager.appendSessionInfo(`swarm: ${request.name}`);

  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager,
    ...(targetModel ? { model: targetModel } : {}),
    ...(targetThinking ? { thinkingLevel: targetThinking } : {}),
    ...subagentToolOptions({ tools: resolvedBaseTools, allExtensionTools: true, mcp: false }),
  });

  persistWorkerSessionFile(sessionManager);
  const wrapper = dependencies.registerSession(session as unknown as AgentSessionLike, {
    suppressCompletionNotifications: true,
  });
  dependencies.invalidateSessionList();

  let disposed = false;
  return {
    sessionId: session.sessionId,
    sessionFile: session.sessionFile ?? sessionManager.getSessionFile(),
    cwd: request.cwd,
    modelLabel: () => formatModelLabel(session.model),
    async setModel(model: unknown, thinkingLevel?: ThinkingLevel) {
      await session.setModel(model as NonNullable<AgentSession["model"]>);
      if (thinkingLevel) session.setThinkingLevel(thinkingLevel);
    },
    async prompt(text: string) {
      if (disposed) return { status: "aborted" };
      sessionManager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "running" });
      dependencies.invalidateSessionList();
      const beforeCount = sessionManager.getEntries().length;
      try {
        await session.prompt(text, { expandPromptTemplates: false, source: "rpc" });
        const entries = sessionManager.getEntries().slice(beforeCount);
        const lastAssistant = entries.findLast(
          (entry) => entry.type === "message" && entry.message.role === "assistant",
        );
        const stopReason = lastAssistant?.type === "message" && lastAssistant.message.role === "assistant"
          ? lastAssistant.message.stopReason
          : undefined;
        const errorMessage = lastAssistant?.type === "message" && lastAssistant.message.role === "assistant"
          ? lastAssistant.message.errorMessage
          : undefined;
        const reply = session.getLastAssistantText()?.trim() || undefined;
        const outcome = stopReason === "aborted"
          ? { status: "aborted" as const, ...(reply ? { text: reply } : {}) }
          : stopReason === "error"
            ? { status: "failed" as const, error: errorMessage || "Worker model returned an error", ...(reply ? { text: reply } : {}) }
            : { status: "completed" as const, ...(reply ? { text: reply } : {}) };
        sessionManager.appendCustomEntry(SUBAGENT_RESULT_TYPE, {
          version: 1,
          status: outcome.status,
          completedAt: new Date().toISOString(),
          ...(outcome.text ? { result: outcome.text.slice(0, AUTO_REPORT_LIMIT) } : {}),
          ...("error" in outcome && outcome.error ? { error: outcome.error } : {}),
        });
        dependencies.invalidateSessionList();
        return outcome;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const outcome = disposed ? { status: "aborted" as const } : { status: "failed" as const, error: message };
        sessionManager.appendCustomEntry(SUBAGENT_RESULT_TYPE, {
          version: 1,
          status: outcome.status,
          completedAt: new Date().toISOString(),
          ...("error" in outcome && outcome.error ? { error: outcome.error } : {}),
        });
        dependencies.invalidateSessionList();
        return outcome;
      }
    },
    async abort() {
      if (disposed) return;
      try {
        await session.abort();
      } catch {
        // Ignore abort errors during teardown.
      }
    },
    async close() {
      if (disposed) return;
      disposed = true;
      try {
        await session.abort();
      } catch {
        // Ignore abort errors during close.
      }
      if (wrapper?.shutdown) {
        await wrapper.shutdown().catch(() => undefined);
      } else if (wrapper?.destroy) {
        await Promise.resolve(wrapper.destroy()).catch(() => undefined);
      } else {
        try {
          session.dispose();
        } catch {
          // Ignore dispose errors during close.
        }
      }
      dependencies.invalidateSessionList();
    },
    getTranscriptExcerpt() {
      return summarizeSessionTranscript(sessionManager);
    },
  };
}

export class LocalSwarmSession {
  title = "";
  active = true;
  private readonly workers = new Map<string, ManagedWorker>();
  private readonly pendingWorkers = new Map<string, { name: string; brief: string }>();
  private readonly posts: SwarmBoardPost[] = [];
  private coordinatorDeliveredSeq = 0;
  private coordinatorNotifyScheduled = false;
  private coordinatorNotifyTimer: ReturnType<typeof setTimeout> | undefined;
  private coordinatorDeliveryInFlight = false;
  private coordinatorPendingWake = false;
  private stopped = false;

  constructor(
    readonly parentSessionId: string,
    private readonly dependencies: LocalSwarmDependencies,
  ) {}

  private notifyStateChange(): void {
    this.dependencies.onStateChange?.(this.parentSessionId, this.snapshot());
  }

  private getParent(): LocalSwarmHostSession | undefined {
    const parent = this.dependencies.getSession(this.parentSessionId);
    return parent?.isAlive() ? parent : undefined;
  }

  private assertCanSpawnWorker(parent: LocalSwarmHostSession): void {
    if (this.stopped) throw new Error("Swarm has stopped.");
    if (!parent.isAlive()) throw new Error("Coordinator session is no longer available.");
  }

  liveWorkerCount(): number {
    let count = 0;
    for (const worker of this.workers.values()) {
      if (worker.state !== "killed") count += 1;
    }
    return count;
  }

  hasWorkingWorkers(): boolean {
    for (const worker of this.workers.values()) {
      if (worker.state === "working") return true;
    }
    return false;
  }

  hasActiveWork(): boolean {
    return this.active && (this.hasWorkingWorkers() || this.coordinatorDeliveryInFlight || this.coordinatorNotifyScheduled);
  }

  hasLiveWorkers(): boolean {
    return this.active && this.liveWorkerCount() > 0;
  }

  snapshot(): SwarmSnapshot {
    const parent = this.getParent();
    return {
      sessionId: this.parentSessionId,
      active: this.active && !this.stopped,
      title: this.title,
      coordinatorModel: parent ? formatModelLabel(parent.inner.model) : "default",
      liveWorkers: this.liveWorkerCount(),
      maxLiveWorkers: SWARM_MAX_LIVE_WORKERS,
      members: [...this.workers.values()].map((worker) => ({
        name: worker.name,
        owner: worker.owner,
        model: worker.handle?.modelLabel() ?? worker.modelLabel,
        workspace: worker.workspace,
        cwd: worker.cwd,
        ...(worker.worktreeBranch ? { branch: worker.worktreeBranch } : {}),
        ...(worker.sessionId ? { sessionId: worker.sessionId } : {}),
        state: worker.state,
        turns: worker.turns,
        ...(worker.lastError ? { lastError: worker.lastError } : {}),
      })),
      posts: [...this.posts],
    };
  }

  private appendBoardPost(from: string, rawText: string, options?: { notifyTargets?: boolean }): SwarmBoardPost {
    const text = rawText.trim();
    if (!text) throw new Error("Message cannot be empty.");
    if (text.length > SWARM_MAX_POST_LENGTH) {
      throw new Error(`Board message exceeds ${SWARM_MAX_POST_LENGTH} characters.`);
    }
    if (this.posts.length >= SWARM_MAX_BOARD_POSTS) {
      throw new Error(`Swarm board limit (${SWARM_MAX_BOARD_POSTS} posts) reached.`);
    }
    const mentions = extractBoardMentions(text);
    const post: SwarmBoardPost = {
      seq: this.posts.length + 1,
      from,
      text,
      timestamp: new Date().toISOString(),
      mentions,
    };
    this.posts.push(post);

    if (from === SWARM_COORDINATOR_NAME) {
      this.coordinatorDeliveredSeq = Math.max(this.coordinatorDeliveredSeq, post.seq);
    }

    if (options?.notifyTargets !== false) {
      const mentionsAll = mentions.includes("all");
      for (const worker of this.workers.values()) {
        if (worker.state === "killed" || worker.name === from) continue;
        if (!mentionsAll && !mentions.includes(worker.name)) continue;
        worker.pendingPosts.push(post);
        if (worker.state === "waiting") {
          this.scheduleWorkerWake(worker);
        }
      }
      if (from !== SWARM_COORDINATOR_NAME && (mentionsAll || mentions.includes(SWARM_COORDINATOR_NAME))) {
        this.scheduleCoordinatorNotification();
      }
    }

    this.notifyStateChange();
    return post;
  }

  private scheduleWorkerWake(worker: ManagedWorker): void {
    if (this.stopped || worker.killRequested || worker.state === "killed" || worker.runningPromise) return;
    if (worker.turns >= SWARM_MAX_WORKER_TURNS) {
      worker.pendingPosts = [];
      worker.lastError = `Worker reached turn limit (${SWARM_MAX_WORKER_TURNS}).`;
      this.notifyStateChange();
      return;
    }
    const posts = worker.pendingPosts.splice(0);
    if (posts.length === 0) return;
    const prompt = [
      "New message(s) mentioning you on the shared swarm board:",
      "",
      formatBoardPostsForPrompt(posts),
      "",
      `Act on any requests directed to @${worker.name}, post your concise update on \`${SWARM_BOARD_TOOL_NAME}\` (mentioning \`@${worker.owner}\` or \`@coordinator\`), and stop when done.`,
    ].join("\n");
    worker.lastReadSeq = Math.max(worker.lastReadSeq, posts.at(-1)?.seq ?? worker.lastReadSeq);
    this.startWorkerTurn(worker, prompt);
  }

  private startWorkerTurn(worker: ManagedWorker, prompt: string): void {
    if (this.stopped || worker.killRequested || !worker.handle) return;
    worker.state = "working";
    worker.turns += 1;
    worker.postedDuringTurn = false;
    worker.lastError = undefined;
    this.notifyStateChange();

    const run = Promise.resolve().then(async () => {
      try {
        if (this.stopped || worker.killRequested) return;
        const outcome = await worker.handle!.prompt(prompt);
        if (outcome.status === "failed") {
          worker.lastError = outcome.error || "Worker turn failed.";
          if (!worker.postedDuringTurn && !this.stopped && !worker.killRequested) {
            this.safeAutoPost(
              worker.name,
              `@${worker.owner} [error] ${worker.lastError}${outcome.text ? `\n\nPartial output:\n${outcome.text.slice(0, AUTO_REPORT_LIMIT)}` : ""}`,
            );
          }
        } else if (outcome.status === "completed" && !worker.postedDuringTurn && outcome.text && !this.stopped && !worker.killRequested) {
          // Ensure coordinator never misses a worker's reply if the model answered directly instead of calling swarm_board.
          this.safeAutoPost(
            worker.name,
            `@${worker.owner} ${outcome.text.slice(0, AUTO_REPORT_LIMIT)}`,
          );
        }
      } catch (error) {
        worker.lastError = error instanceof Error ? error.message : String(error);
        if (!worker.postedDuringTurn && !this.stopped && !worker.killRequested) {
          this.safeAutoPost(worker.name, `@${worker.owner} [error] ${worker.lastError}`);
        }
      } finally {
        worker.runningPromise = undefined;
        if (this.stopped || worker.killRequested) {
          worker.state = "killed";
          worker.pendingPosts = [];
        } else {
          worker.state = "waiting";
          if (worker.pendingPosts.length > 0 && worker.turns < SWARM_MAX_WORKER_TURNS) {
            this.scheduleWorkerWake(worker);
          } else {
            worker.pendingPosts = [];
            if (!this.hasWorkingWorkers() && this.hasUnreadCoordinatorPosts()) {
              this.scheduleCoordinatorNotification();
            }
          }
        }
        this.notifyStateChange();
      }
    });
    worker.runningPromise = run;
  }

  private safeAutoPost(from: string, text: string): void {
    try {
      if (this.posts.length < SWARM_MAX_BOARD_POSTS) {
        this.appendBoardPost(from, text.slice(0, SWARM_MAX_POST_LENGTH));
      }
    } catch {
      // Ignore board capacity errors during fallback reporting.
    }
  }

  private hasUnreadCoordinatorPosts(): boolean {
    return this.posts.some((post) => post.seq > this.coordinatorDeliveredSeq && post.from !== SWARM_COORDINATOR_NAME);
  }

  private scheduleCoordinatorNotification(): void {
    if (this.stopped || !this.active) return;
    this.coordinatorPendingWake = true;
    if (this.coordinatorNotifyScheduled || this.coordinatorDeliveryInFlight) return;
    this.coordinatorNotifyScheduled = true;
    this.coordinatorNotifyTimer = setTimeout(() => {
      this.coordinatorNotifyScheduled = false;
      this.coordinatorNotifyTimer = undefined;
      void this.flushCoordinatorNotifications();
    }, COORDINATOR_NOTIFY_DEBOUNCE_MS);
    this.coordinatorNotifyTimer.unref?.();
  }

  private async flushCoordinatorNotifications(): Promise<void> {
    if (this.stopped || !this.active || this.coordinatorDeliveryInFlight) return;
    this.coordinatorDeliveryInFlight = true;
    try {
      while (!this.stopped && this.active && this.coordinatorPendingWake) {
        this.coordinatorPendingWake = false;
        const unread = this.posts.filter(
          (post) => post.seq > this.coordinatorDeliveredSeq && post.from !== SWARM_COORDINATOR_NAME,
        );
        if (unread.length === 0) break;
        const parent = this.getParent();
        if (!parent) break;
        await parent.waitUntilReady();
        if (this.stopped || !this.active || !parent.isAlive()) break;

        const maxSeq = unread.at(-1)!.seq;
        const content = [
          `**Swarm board update** (${unread.length} new message${unread.length === 1 ? "" : "s"})`,
          "",
          formatBoardPostsForPrompt(unread),
        ].join("\n");
        const message = {
          customType: SWARM_BOARD_NOTIFICATION_TYPE,
          content,
          display: true,
          details: {
            title: this.title || undefined,
            fromSeq: unread[0].seq,
            toSeq: maxSeq,
            count: unread.length,
          },
        };

        this.coordinatorDeliveredSeq = Math.max(this.coordinatorDeliveredSeq, maxSeq);
        if (parent.isRunning()) {
          const outcome = await this.steerIntoCoordinatorRun(parent, message, maxSeq);
          if (outcome === "delivered") continue;
          if (!parent.isAlive() || this.stopped || !this.active) break;
        }
        parent.refreshBackgroundContext?.();
        await parent.inner.sendCustomMessage(message, {
          deliverAs: "followUp",
          triggerTurn: true,
        });
      }
    } catch (error) {
      console.error("[pi-web] failed to deliver swarm board update:", error instanceof Error ? error.message : error);
    } finally {
      this.coordinatorDeliveryInFlight = false;
      if (!this.stopped && this.active && this.coordinatorPendingWake && this.hasUnreadCoordinatorPosts()) {
        this.scheduleCoordinatorNotification();
      }
    }
  }

  private steerIntoCoordinatorRun(
    parent: LocalSwarmHostSession,
    message: { customType: string; content: string; display: boolean; details: Record<string, unknown> },
    toSeq: number,
  ): Promise<"delivered" | "idle"> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome: "delivered" | "idle") => {
        if (settled) return;
        settled = true;
        clearInterval(idleCheck);
        queueMicrotask(unsubscribe);
        resolve(outcome);
      };
      const unsubscribe = parent.inner.subscribe((event) => {
        if (settled) return;
        if (event.type === "message_end") {
          const candidate = event.message as { role?: unknown; customType?: unknown; details?: { toSeq?: unknown } } | undefined;
          if (
            candidate?.role === "custom"
            && candidate.customType === SWARM_BOARD_NOTIFICATION_TYPE
            && candidate.details?.toSeq === toSeq
          ) {
            finish("delivered");
          }
          return;
        }
        if (event.type !== "turn_end") return;
        if (!canSteerCoordinator(parent, event.message)) return;
        parent.inner.sendCustomMessage(message, { deliverAs: "steer" }).catch((error) => {
          console.error("[pi-web] failed to steer swarm board update:", error instanceof Error ? error.message : error);
        });
      });
      const idleCheck = setInterval(() => {
        if (!parent.isAlive() || !parent.isRunning() || this.stopped) finish("idle");
      }, PARENT_IDLE_POLL_MS);
      idleCheck.unref?.();
    });
  }

  private resolveForkContext(forkSource: string): string {
    const trimmed = forkSource.trim().toLowerCase();
    if (trimmed === SWARM_COORDINATOR_NAME) {
      const parent = this.getParent();
      if (!parent) throw new Error("Coordinator session is unavailable for fork.");
      return summarizeSessionTranscript(parent.inner.sessionManager);
    }
    const sourceWorker = this.workers.get(trimmed);
    if (!sourceWorker?.handle) {
      throw new Error(`Cannot fork from unknown or uninitialized member "${forkSource}".`);
    }
    return sourceWorker.handle.getTranscriptExcerpt();
  }

  private assertCanManageWorker(caller: string, worker: ManagedWorker): void {
    if (caller === SWARM_COORDINATOR_NAME) return;
    if (worker.owner !== caller) {
      throw new Error(`Worker "@${caller}" can only manage workers it added (not "@${worker.name}", owned by "@${worker.owner}").`);
    }
  }

  private matchingWorkers(caller: string, targetName: string): ManagedWorker[] {
    if (targetName === "all") {
      return [...this.workers.values()].filter(
        (worker) => worker.state !== "killed" && (caller === SWARM_COORDINATOR_NAME || worker.owner === caller),
      );
    }
    const exact = this.workers.get(targetName);
    if (exact) {
      this.assertCanManageWorker(caller, exact);
      return [exact];
    }
    const groupPrefix = `${targetName}-`;
    const grouped = [...this.workers.values()].filter(
      (worker) => worker.state !== "killed" && worker.name.startsWith(groupPrefix) && /^\d+$/.test(worker.name.slice(groupPrefix.length)),
    );
    if (grouped.length > 0) {
      for (const worker of grouped) this.assertCanManageWorker(caller, worker);
      return grouped;
    }
    return [];
  }

  async executeSwarmAction(caller: string, toolCallId: string, params: SwarmActionParams): Promise<ToolTextResult> {
    const parent = this.getParent();
    if (!parent) return jsonToolResult({ error: "Coordinator session is no longer available." }, true);

    switch (params.action) {
      case "title": {
        if (caller !== SWARM_COORDINATOR_NAME) {
          return jsonToolResult({ error: "Only the coordinator may set the swarm title." }, true);
        }
        const title = params.title?.trim() ?? "";
        if (!title) return jsonToolResult({ error: "Provide a non-empty title." }, true);
        this.title = title;
        this.notifyStateChange();
        return jsonToolResult({ ok: true, title: this.title });
      }

      case "models": {
        const models = await listSwarmModels(getModelRuntime(parent.inner), params.all === true);
        return jsonToolResult({
          current: formatModelLabel(parent.inner.model),
          models,
        });
      }

      case "status": {
        const snap = this.snapshot();
        return jsonToolResult({
          title: snap.title || undefined,
          active: snap.active,
          coordinator: { name: SWARM_COORDINATOR_NAME, model: snap.coordinatorModel },
          liveWorkers: snap.liveWorkers,
          maxLiveWorkers: snap.maxLiveWorkers,
          members: snap.members,
          boardPosts: snap.posts.length,
        });
      }

      case "add": {
        if (this.stopped) return jsonToolResult({ error: "Swarm has stopped." }, true);
        const baseName = params.name?.trim().toLowerCase() ?? "";
        const brief = params.brief?.trim() ?? "";
        if (!baseName) return jsonToolResult({ error: "Provide a worker name." }, true);
        if (!brief) return jsonToolResult({ error: "Provide a brief describing what the worker owns and what done looks like." }, true);
        if (params.tasks && params.tasks.length > 0 && params.n && params.n > 1) {
          return jsonToolResult({ error: "Specify either `tasks` or `n`, not both." }, true);
        }

        const targets: Array<{ name: string; brief: string }> = [];
        if (params.tasks && params.tasks.length > 0) {
          for (let i = 0; i < params.tasks.length; i += 1) {
            const slice = params.tasks[i]?.trim();
            if (!slice) return jsonToolResult({ error: `Task slice #${i + 1} cannot be empty.` }, true);
            targets.push({
              name: `${baseName}-${i + 1}`,
              brief: `${brief}\n\nYour assigned slice (${i + 1}/${params.tasks.length}):\n${slice}`,
            });
          }
        } else if (params.n && params.n > 1) {
          const count = Math.floor(params.n);
          for (let i = 1; i <= count; i += 1) {
            targets.push({ name: `${baseName}-${i}`, brief });
          }
        } else {
          targets.push({ name: baseName, brief });
        }

        for (const target of targets) {
          if (!isValidSwarmWorkerName(target.name)) {
            return jsonToolResult({
              error: `Invalid worker name "${target.name}". Use lowercase a-z, 0-9, -, _ (starting with letter/digit, max 24 chars); "all", "coordinator", and "coordinator-*" are reserved.`,
            }, true);
          }
          const existing = this.workers.get(target.name);
          const state = this.pendingWorkers.has(target.name) ? "starting" : existing?.state;
          if (state && state !== "killed") {
            return jsonToolResult({ error: `Worker "@${target.name}" already exists (${state}).` }, true);
          }
        }

        const live = this.liveWorkerCount();
        const pending = this.pendingWorkers.size;
        if (live + pending + targets.length > SWARM_MAX_LIVE_WORKERS) {
          return jsonToolResult({
            error: `Swarm capacity exceeded: ${live} live workers${pending ? ` + ${pending} starting` : ""} + ${targets.length} requested exceeds the limit of ${SWARM_MAX_LIVE_WORKERS}. Kill finished workers first.`,
          }, true);
        }

        const workspace: SwarmWorkspaceMode = params.workspace ?? "inherit";
        if (workspace !== "inherit" && workspace !== "share") {
          return jsonToolResult({ error: `Unsupported workspace mode "${workspace}". Use "inherit" or "share".` }, true);
        }

        const callerWorker = caller === SWARM_COORDINATOR_NAME ? undefined : this.workers.get(caller);
        const callerCwd = callerWorker?.cwd ?? parent.cwd;
        // A worker's checkout can be removed before its descendants' worktrees.
        const worktreeOriginCwd = callerWorker?.worktreeOriginCwd ?? parent.cwd;
        if (workspace === "share" && isChatFolderPath(callerCwd)) {
          return jsonToolResult({ error: 'Workspace mode "share" requires a git project repository.' }, true);
        }

        let forkContext: string | undefined;
        if (params.fork?.trim()) {
          try {
            forkContext = this.resolveForkContext(params.fork);
          } catch (error) {
            return jsonToolResult({ error: error instanceof Error ? error.message : String(error) }, true);
          }
        }

        // Validate model eagerly before creating worktrees or worker sessions.
        const runtime = getModelRuntime(parent.inner);
        let modelResolved: { model: unknown; thinkingLevel?: ThinkingLevel } | undefined;
        if (params.model?.trim()) {
          try {
            modelResolved = resolveSwarmModel(runtime, params.model);
          } catch (error) {
            return jsonToolResult({ error: error instanceof Error ? error.message : String(error) }, true);
          }
        }

        const readOnly = isParentReadOnly(parent);
        const worktreeAdder = this.dependencies.addWorktree ?? addWorktree;
        const worktreeRemover = this.dependencies.removeWorktree ?? removeWorktree;
        const workerOpener = this.dependencies.openWorker
          ?? ((req: OpenLocalSwarmWorkerRequest) => openDefaultLocalSwarmWorker(req, this.dependencies));

        const spawned: Array<{
          name: string;
          sessionId: string;
          model: string;
          workspace: SwarmWorkspaceMode;
          cwd: string;
          branch?: string;
          boardSeq: number;
        }> = [];

        // Reserve the entire batch before the first await, then transfer each slot to the roster.
        for (const target of targets) this.pendingWorkers.set(target.name, target);
        try {
          for (const target of targets) {
            let worktree: { path: string; branch: string } | undefined;
            let handle: LocalSwarmWorkerHandle | undefined;
            let registered = false;
            try {
              this.assertCanSpawnWorker(parent);
              if (workspace === "share") {
                const branch = `pi-swarm-${sanitizeWorktreeSlug(target.name)}-${randomUUID().slice(0, 8)}`;
                worktree = await worktreeAdder(callerCwd, branch);
                this.assertCanSpawnWorker(parent);
              }
              const workerCwd = worktree?.path ?? callerCwd;
              const post = this.appendBoardPost(
                caller,
                `@${target.name} ${target.brief}`,
                { notifyTargets: false },
              );
              this.assertCanSpawnWorker(parent);

              handle = await workerOpener({
                parentSessionId: this.parentSessionId,
                parent,
                name: target.name,
                owner: caller,
                brief: target.brief,
                cwd: workerCwd,
                workspace,
                branch: worktree?.branch,
                modelRef: params.model,
                inheritedModel: modelResolved?.model ?? parent.inner.model,
                inheritedThinkingLevel: modelResolved?.thinkingLevel,
                readOnly,
                toolCallId,
                swarmTool: this.createSwarmTool(target.name),
                boardTool: this.createBoardTool(target.name),
              });
              this.assertCanSpawnWorker(parent);

              const worker: ManagedWorker = {
                name: target.name,
                owner: caller,
                brief: target.brief,
                workspace,
                cwd: workerCwd,
                worktreeOriginCwd,
                worktreePath: worktree?.path,
                worktreeBranch: worktree?.branch,
                modelLabel: handle.modelLabel(),
                sessionId: handle.sessionId,
                state: "waiting",
                turns: 0,
                handle,
                pendingPosts: [],
                lastReadSeq: post.seq,
                postedDuringTurn: false,
                killRequested: false,
              };
              this.workers.set(target.name, worker);
              getWorkerSessionOwners().set(handle.sessionId, this.parentSessionId);
              this.pendingWorkers.delete(target.name);
              registered = true;

              const initialPrompt = [
                this.title ? `Swarm: ${this.title}` : "Swarm assignment",
                "",
                `Your roster name: @${target.name}`,
                `Assigned by: @${caller}`,
                `Workspace: ${workerCwd}${worktree ? ` (isolated git worktree on branch "${worktree.branch}")` : " (shared checkout)"}`,
                ...(forkContext ? ["", "Forked background context:", forkContext] : []),
                "",
                "Your assignment:",
                target.brief,
                "",
                `Post updates on \`${SWARM_BOARD_TOOL_NAME}\` mentioning \`@${caller}\` when you have results or need coordination.`,
              ].join("\n");

              this.startWorkerTurn(worker, initialPrompt);
              spawned.push({
                name: target.name,
                sessionId: handle.sessionId,
                model: worker.modelLabel,
                workspace,
                cwd: workerCwd,
                ...(worktree ? { branch: worktree.branch } : {}),
                boardSeq: post.seq,
              });
            } catch (error) {
              if (!registered) {
                // stop() only tears down published workers; this add owns any later arrivals.
                await handle?.close().catch(() => undefined);
                if (worktree) {
                  await worktreeRemover(worktreeOriginCwd, worktree.path, true).catch(() => undefined);
                }
              }
              return jsonToolResult({
                error: `Failed to spawn "@${target.name}": ${error instanceof Error ? error.message : String(error)}`,
                spawned,
              }, true);
            }
          }
        } finally {
          for (const target of targets) {
            if (this.pendingWorkers.get(target.name) === target) this.pendingWorkers.delete(target.name);
          }
        }

        return jsonToolResult({
          ok: true,
          spawned,
          liveWorkers: this.liveWorkerCount(),
          maxLiveWorkers: SWARM_MAX_LIVE_WORKERS,
        });
      }

      case "model": {
        const modelRef = params.model?.trim() ?? "";
        if (!modelRef) return jsonToolResult({ error: "Provide the target `model` to switch to." }, true);
        let resolved: { model: unknown; thinkingLevel?: ThinkingLevel } | undefined;
        try {
          resolved = resolveSwarmModel(getModelRuntime(parent.inner), modelRef);
        } catch (error) {
          return jsonToolResult({ error: error instanceof Error ? error.message : String(error) }, true);
        }
        if (!resolved?.model) return jsonToolResult({ error: `Model not found: ${modelRef}` }, true);

        const targetName = params.name?.trim().toLowerCase() || caller;
        if (targetName === caller && caller === SWARM_COORDINATOR_NAME) {
          const innerSession = parent.inner as unknown as AgentSession;
          await innerSession.setModel(resolved.model as NonNullable<AgentSession["model"]>);
          if (resolved.thinkingLevel) innerSession.setThinkingLevel(resolved.thinkingLevel);
          this.notifyStateChange();
          return jsonToolResult({
            ok: true,
            switched: [{ name: SWARM_COORDINATOR_NAME, model: formatModelLabel(resolved.model) }],
          });
        }

        const targets = targetName === caller
          ? [this.workers.get(caller)].filter((worker): worker is ManagedWorker => Boolean(worker && worker.state !== "killed"))
          : this.matchingWorkers(caller, targetName);
        if (targets.length === 0) {
          return jsonToolResult({ error: `No matching live worker found for "${targetName}".` }, true);
        }

        const busy = targets.filter((worker) => worker.state === "working" && worker.name !== caller);
        if (busy.length > 0) {
          return jsonToolResult({
            error: `Cannot switch model while worker(s) are working: ${busy.map((w) => `@${w.name}`).join(", ")}. Wait until they are waiting.`,
          }, true);
        }

        const switched: Array<{ name: string; model: string }> = [];
        for (const worker of targets) {
          if (!worker.handle) continue;
          await worker.handle.setModel(resolved.model, resolved.thinkingLevel);
          worker.modelLabel = worker.handle.modelLabel();
          switched.push({ name: worker.name, model: worker.modelLabel });
        }
        this.notifyStateChange();
        return jsonToolResult({ ok: true, switched });
      }

      case "kill": {
        const targetName = params.name?.trim().toLowerCase() ?? "";
        if (!targetName) return jsonToolResult({ error: "Provide the worker `name` to kill." }, true);
        if (targetName === SWARM_COORDINATOR_NAME) {
          return jsonToolResult({ error: "Cannot kill the coordinator." }, true);
        }
        let targets: ManagedWorker[];
        try {
          targets = this.matchingWorkers(caller, targetName);
        } catch (error) {
          return jsonToolResult({ error: error instanceof Error ? error.message : String(error) }, true);
        }
        if (targets.length === 0) {
          return jsonToolResult({ error: `Worker "${targetName}" not found or already killed.` }, true);
        }

        const killed: Array<{ name: string; worktreeCleanupError?: string }> = [];
        for (const worker of targets) {
          const cleanupError = await this.killWorker(worker);
          killed.push({ name: worker.name, ...(cleanupError ? { worktreeCleanupError: cleanupError } : {}) });
        }
        return jsonToolResult({
          ok: true,
          killed,
          liveWorkers: this.liveWorkerCount(),
          maxLiveWorkers: SWARM_MAX_LIVE_WORKERS,
        });
      }

      default:
        return jsonToolResult({ error: `Unknown swarm action: ${String((params as { action?: unknown }).action)}` }, true);
    }
  }

  async executeBoardAction(caller: string, params: SwarmBoardParams): Promise<ToolTextResult> {
    const worker = caller === SWARM_COORDINATOR_NAME ? undefined : this.workers.get(caller);
    let posted: SwarmBoardPost | undefined;
    if (params.message !== undefined && params.message.trim().length > 0) {
      try {
        posted = this.appendBoardPost(caller, params.message);
        if (worker) worker.postedDuringTurn = true;
      } catch (error) {
        return jsonToolResult({ error: error instanceof Error ? error.message : String(error) }, true);
      }
    }

    const cursor = params.after !== undefined
      ? params.after
      : caller === SWARM_COORDINATOR_NAME
        ? 0
        : worker?.lastReadSeq ?? 0;

    const visiblePosts = this.posts.filter((post) => post.seq > cursor).slice(-40);
    const nextSeq = visiblePosts.at(-1)?.seq ?? this.posts.at(-1)?.seq ?? cursor;
    if (caller === SWARM_COORDINATOR_NAME) {
      this.coordinatorDeliveredSeq = Math.max(this.coordinatorDeliveredSeq, nextSeq);
    } else if (worker) {
      worker.lastReadSeq = Math.max(worker.lastReadSeq, nextSeq);
    }

    const snap = this.snapshot();
    return jsonToolResult({
      title: snap.title || undefined,
      ...(posted ? { posted: { seq: posted.seq, mentions: posted.mentions } } : {}),
      members: snap.members.map((m) => ({ name: m.name, state: m.state, model: m.model, workspace: m.workspace })),
      posts: visiblePosts,
      next: nextSeq,
    });
  }

  createSwarmTool(caller: string, options?: { defaultActive?: boolean }): ToolDefinition {
    return defineTool({
      name: SWARM_TOOL_NAME,
      label: "Swarm",
      description: [
        "Manage the local multi-agent swarm working with you on the shared message board.",
        'Actions: "title" names the swarm (coordinator only); "models" lists available local models; "status" lists members, models, workspaces, and states (working, waiting, killed);',
        '"add" spawns a worker under `name` (or `<name>-1..k` with `n` or `tasks`), posts `brief` publicly on the board as `@name`, and runs it concurrently in the background (`workspace: "inherit"` shares cwd for readers/verifiers; `workspace: "share"` creates a local git worktree for concurrent editing authors; optional `fork` seeds context from an existing member or "coordinator"; max 20 live workers);',
        '"model" switches a waiting worker (or `<name>-<k>` group, "all", or yourself) to another model;',
        '"kill" permanently terminates a worker and deletes its temporary `share` worktree (merge/land its work first).',
      ].join(" "),
      ...(options?.defaultActive === false ? { defaultActive: false } : {}),
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("status"),
          Type.Literal("models"),
          Type.Literal("add"),
          Type.Literal("model"),
          Type.Literal("kill"),
          Type.Literal("title"),
        ]),
        name: Type.Optional(Type.String({ description: "Worker roster name (or base name for n/tasks, or 'all' for model)." })),
        brief: Type.Optional(Type.String({ description: "Worker assignment for add: what it owns and what done looks like." })),
        n: Type.Optional(Type.Integer({ minimum: 1, maximum: SWARM_MAX_LIVE_WORKERS, description: "Number of homogeneous copies (<name>-1..n)." })),
        tasks: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: SWARM_MAX_LIVE_WORKERS, description: "Per-worker slice targets (<name>-1..k)." })),
        model: Type.Optional(Type.String({ description: "Model id (provider/modelId or name) for add or model action." })),
        workspace: Type.Optional(Type.Union([Type.Literal("inherit"), Type.Literal("share")], { description: "inherit shares cwd; share creates an isolated git worktree." })),
        fork: Type.Optional(Type.String({ description: "Optional existing member name (or 'coordinator') whose recent conversation context to seed." })),
        title: Type.Optional(Type.String({ description: "Short swarm title for action='title'." })),
        all: Type.Optional(Type.Boolean({ description: "For action='models': list all configured models." })),
      }),
      execute: (toolCallId, params) => this.executeSwarmAction(caller, toolCallId, params as SwarmActionParams),
    }) as unknown as ToolDefinition;
  }

  createBoardTool(caller: string, options?: { defaultActive?: boolean }): ToolDefinition {
    return defineTool({
      name: SWARM_BOARD_TOOL_NAME,
      label: "Swarm board",
      description:
        "Read the shared swarm message board and optionally post a public message. Mention @<name> to wake a waiting worker, @coordinator to notify the coordinator, or @all to notify every peer. Use mentions when requesting action or reporting results.",
      ...(options?.defaultActive === false ? { defaultActive: false } : {}),
      parameters: Type.Object({
        message: Type.Optional(Type.String({ minLength: 1, maxLength: SWARM_MAX_POST_LENGTH, description: "Public message to post on the board." })),
        after: Type.Optional(Type.Integer({ minimum: 0, description: "Only return posts with seq > after." })),
      }),
      execute: (_toolCallId, params) => this.executeBoardAction(caller, params as SwarmBoardParams),
    }) as unknown as ToolDefinition;
  }

  private async killWorker(worker: ManagedWorker): Promise<string | undefined> {
    worker.killRequested = true;
    worker.pendingPosts = [];
    if (worker.sessionId) getWorkerSessionOwners().delete(worker.sessionId);
    try {
      await worker.handle?.abort();
      await worker.runningPromise?.catch(() => undefined);
      await worker.handle?.close();
    } finally {
      worker.state = "killed";
      worker.handle = undefined;
    }

    let cleanupError: string | undefined;
    if (worker.worktreePath) {
      const worktreeRemover = this.dependencies.removeWorktree ?? removeWorktree;
      try {
        await worktreeRemover(worker.worktreeOriginCwd, worker.worktreePath, true);
      } catch (error) {
        cleanupError = error instanceof Error ? error.message : String(error);
      }
      worker.worktreePath = undefined;
    }

    this.notifyStateChange();
    return cleanupError;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.active = false;
    if (this.coordinatorNotifyTimer) {
      clearTimeout(this.coordinatorNotifyTimer);
      this.coordinatorNotifyTimer = undefined;
    }
    this.coordinatorNotifyScheduled = false;
    this.coordinatorPendingWake = false;

    const liveWorkers = [...this.workers.values()].filter((worker) => worker.state !== "killed");
    await Promise.all(liveWorkers.map((worker) => this.killWorker(worker).catch(() => undefined)));
    this.notifyStateChange();
  }
}

export interface LocalSwarmController {
  getSwarm(parentSessionId: string): LocalSwarmSession | undefined;
  ensureSwarm(parentSessionId: string): LocalSwarmSession;
  getSnapshot(parentSessionId: string): SwarmSnapshot | undefined;
  stopSwarm(parentSessionId: string): Promise<void>;
  hasActiveWork(sessionId: string): boolean;
  isLiveSwarmSession(sessionId: string): boolean;
  getSessionIdsWithActiveWork(): string[];
  subscribeStateChange(parentSessionId: string, listener: (snapshot: SwarmSnapshot) => void): () => void;
}

export function createLocalSwarmController(dependencies: LocalSwarmDependencies): LocalSwarmController {
  const listeners = new Map<string, Set<(snapshot: SwarmSnapshot) => void>>();
  const wrappedDeps: LocalSwarmDependencies = {
    ...dependencies,
    onStateChange: (parentSessionId, snapshot) => {
      dependencies.onStateChange?.(parentSessionId, snapshot);
      const sessionListeners = listeners.get(parentSessionId);
      if (!sessionListeners) return;
      for (const listener of sessionListeners) {
        try {
          listener(snapshot);
        } catch {
          // Isolate UI listener failures from swarm execution.
        }
      }
    },
  };

  const getSwarm = (parentSessionId: string): LocalSwarmSession | undefined => {
    const existing = getSwarmMap().get(parentSessionId);
    return existing?.active ? existing : undefined;
  };

  const ensureSwarm = (parentSessionId: string): LocalSwarmSession => {
    const existing = getSwarm(parentSessionId);
    if (existing) return existing;
    const created = new LocalSwarmSession(parentSessionId, wrappedDeps);
    getSwarmMap().set(parentSessionId, created);
    return created;
  };

  const stopSwarm = async (parentSessionId: string): Promise<void> => {
    const existing = getSwarmMap().get(parentSessionId);
    if (!existing) return;
    getSwarmMap().delete(parentSessionId);
    await existing.stop();
  };

  return {
    getSwarm,
    ensureSwarm,
    getSnapshot: (parentSessionId) => getSwarmMap().get(parentSessionId)?.snapshot(),
    stopSwarm,
    hasActiveWork: (sessionId) => getSwarm(sessionId)?.hasActiveWork() === true,
    isLiveSwarmSession: (sessionId) => {
      if (getSwarm(sessionId)?.hasLiveWorkers()) return true;
      const parentId = getWorkerSessionOwners().get(sessionId);
      return Boolean(parentId && getSwarm(parentId)?.hasLiveWorkers());
    },
    getSessionIdsWithActiveWork: () => {
      const ids: string[] = [];
      for (const [sessionId, swarm] of getSwarmMap()) {
        if (swarm.hasActiveWork()) ids.push(sessionId);
      }
      return ids;
    },
    subscribeStateChange: (parentSessionId, listener) => {
      let set = listeners.get(parentSessionId);
      if (!set) {
        set = new Set();
        listeners.set(parentSessionId, set);
      }
      set.add(listener);
      return () => {
        const current = listeners.get(parentSessionId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) listeners.delete(parentSessionId);
      };
    },
  };
}

/** Global helper for rpc-manager idle/running/notification guards. */
export function hasActiveLocalSwarmWork(sessionId: string): boolean {
  return getSwarmMap().get(sessionId)?.hasActiveWork() === true;
}

/** Global helper sparing live swarm coordinators and waiting workers from premature idle eviction. */
export function isLiveLocalSwarmSession(sessionId: string): boolean {
  if (getSwarmMap().get(sessionId)?.hasLiveWorkers()) return true;
  const parentId = getWorkerSessionOwners().get(sessionId);
  return Boolean(parentId && getSwarmMap().get(parentId)?.hasLiveWorkers());
}

/** Every session currently waiting on active local swarm worker execution or board delivery. */
export function getSessionIdsWithActiveLocalSwarmWork(): string[] {
  const ids: string[] = [];
  for (const [sessionId, swarm] of getSwarmMap()) {
    if (swarm.hasActiveWork()) ids.push(sessionId);
  }
  return ids;
}
