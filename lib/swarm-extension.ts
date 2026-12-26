import {
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  type InlineExtension,
  type LoadExtensionsResult,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  SWARM_BOARD_TOOL_NAME,
  SWARM_COORDINATOR_NAME,
  SWARM_MAX_LIVE_WORKERS,
  SWARM_MAX_POST_LENGTH,
  SWARM_TOOL_NAME,
  type LocalSwarmController,
  type SwarmActionParams,
  type SwarmBoardParams,
  type SwarmSnapshot,
} from "./local-swarm";

// Built-in local /swarm inline extension for Pi Agent Desktop (Stable, local-only).
// Mirrors Antigravity's /swarm multi-agent coordinator workflow using local Pi SDK
// sessions, a shared message board with @name / @coordinator / @all mentions, and
// optional local git worktree isolation (`workspace: "share"`):
//   - /swarm <task>: activates local swarm mode on this session and launches coordinator
//   - /swarm (no args): prints swarm roster, states, and recent board posts (no turn)
//   - /swarm-stop: kills all live workers, cleans up temporary worktrees, clears mode
//   - `swarm` & `swarm_board` tools (defaultActive: false; zero overhead on normal chats)

export const SWARM_EXTENSION_NAME = "pi-web-swarm";
export const SWARM_EXTENSION_PATH = `<inline:${SWARM_EXTENSION_NAME}>`;
export const SWARM_ENTRY_TYPE = "pi-web:swarm";
export const SWARM_STATUS_MESSAGE_TYPE = "pi-web:swarm-status";
export const SWARM_WIDGET_KEY = "pi-swarm";
export const SWARM_PROMPT_SECTION = "swarm";

export const SWARM_COMMAND_NAMES = ["swarm", "swarm-stop"] as const;
export const SWARM_TOOL_NAMES = [SWARM_TOOL_NAME, SWARM_BOARD_TOOL_NAME] as const;

export interface SwarmRecord {
  status: "active" | "stopped";
  task?: string;
  title?: string;
  startedAt: number;
  stoppedAt?: number;
}

export interface SwarmBranchState {
  active: boolean;
  task?: string;
  title?: string;
  startedAt?: number;
}

export interface SwarmExtensionOptions {
  controller: LocalSwarmController;
  now?: () => number;
}

function parseSwarmRecord(data: unknown): SwarmRecord | null {
  if (!data || typeof data !== "object") return null;
  const raw = data as Record<string, unknown>;
  if (raw.status !== "active" && raw.status !== "stopped") return null;
  if (typeof raw.startedAt !== "number" || !Number.isFinite(raw.startedAt)) return null;
  return {
    status: raw.status,
    startedAt: raw.startedAt,
    ...(typeof raw.task === "string" && raw.task.trim() ? { task: raw.task.trim() } : {}),
    ...(typeof raw.title === "string" && raw.title.trim() ? { title: raw.title.trim() } : {}),
    ...(typeof raw.stoppedAt === "number" && Number.isFinite(raw.stoppedAt) ? { stoppedAt: raw.stoppedAt } : {}),
  };
}

/** Reconstruct whether local swarm mode is active on the current session branch. */
export function reconstructSwarmBranchState(entries: readonly SessionEntry[]): SwarmBranchState {
  let latest: SwarmRecord | null = null;
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== SWARM_ENTRY_TYPE) continue;
    const record = parseSwarmRecord(entry.data);
    if (!record) continue;
    latest = record;
  }
  if (!latest || latest.status !== "active") {
    return { active: false };
  }
  return {
    active: true,
    ...(latest.task ? { task: latest.task } : {}),
    ...(latest.title ? { title: latest.title } : {}),
    startedAt: latest.startedAt,
  };
}

function summarizeInline(text: string, maxChars = 100): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, maxChars - 1)}…`;
}

export function formatSwarmWidgetLines(
  state: SwarmBranchState,
  snapshot?: SwarmSnapshot,
): string[] {
  const title = snapshot?.title || state.title || "Local Swarm";
  const members = snapshot?.members ?? [];
  const working = members.filter((member) => member.state === "working").length;
  const waiting = members.filter((member) => member.state === "waiting").length;
  const live = working + waiting;
  const headerParts = [`Swarm: ${summarizeInline(title, 48)}`];
  if (live > 0) {
    headerParts.push(`${working} working · ${waiting} waiting (${live}/${SWARM_MAX_LIVE_WORKERS})`);
  } else {
    headerParts.push("coordinator active");
  }
  const postsCount = snapshot?.posts.length ?? 0;
  if (postsCount > 0) headerParts.push(`${postsCount} board post${postsCount === 1 ? "" : "s"}`);

  const liveRoster = members
    .filter((member) => member.state !== "killed")
    .slice(0, 6)
    .map((member) => `@${member.name}(${member.state})`)
    .join(", ");
  const detail = liveRoster
    ? `${liveRoster}${live > 6 ? `, +${live - 6} more` : ""}  (/swarm-stop to end)`
    : `${state.task ? summarizeInline(state.task, 96) : "Use swarm tool to spawn workers"}  (/swarm-stop to end)`;

  return [headerParts.join(" · "), detail];
}

export function formatSwarmStatusMessage(
  state: SwarmBranchState,
  snapshot?: SwarmSnapshot,
): string {
  const lines: string[] = [];
  if (!state.active && !snapshot?.active) {
    lines.push("No active local swarm on this branch.");
    lines.push("Start one with `/swarm <task>` to coordinate parallel local workers on a shared board.");
    return lines.join("\n");
  }

  const title = snapshot?.title || state.title || "Local Swarm";
  const members = snapshot?.members ?? [];
  const live = snapshot?.liveWorkers ?? members.filter((m) => m.state !== "killed").length;
  lines.push(`**Active Swarm: ${title}** (${live}/${SWARM_MAX_LIVE_WORKERS} live workers)`);
  if (state.task) lines.push(`> ${state.task}`);

  if (members.length > 0) {
    lines.push("");
    lines.push("**Roster**");
    for (const member of members) {
      const ws = member.workspace === "share" && member.branch
        ? `worktree:${member.branch}`
        : member.workspace;
      const err = member.lastError ? ` — error: ${summarizeInline(member.lastError, 80)}` : "";
      lines.push(`- \`@${member.name}\` [${member.state}] · model \`${member.model}\` · ${ws} · turns: ${member.turns}${err}`);
    }
  } else {
    lines.push("");
    lines.push("_No workers spawned yet._");
  }

  const recentPosts = (snapshot?.posts ?? []).slice(-8);
  if (recentPosts.length > 0) {
    lines.push("");
    lines.push("**Recent board posts**");
    for (const post of recentPosts) {
      lines.push(`- #${post.seq} \`@${post.from}\`: ${summarizeInline(post.text, 140)}`);
    }
  }

  lines.push("");
  lines.push("Run `/swarm-stop` to terminate all workers and clean up any temporary `share` worktrees.");
  return lines.join("\n");
}

export function buildSwarmPromptSection(
  state: SwarmBranchState,
  snapshot?: SwarmSnapshot,
): string {
  const title = snapshot?.title || state.title;
  const members = snapshot?.members ?? [];
  const live = members.filter((member) => member.state !== "killed");
  const rosterSummary = live.length > 0
    ? live.map((m) => `@${m.name} (${m.state}, ${m.workspace}${m.branch ? `:${m.branch}` : ""}, ${m.model})`).join("; ")
    : "none yet";

  return [
    "You are the **coordinator** of an active local multi-agent swarm (`/swarm`).",
    ...(title ? [`Swarm title: ${title}`] : []),
    ...(state.task ? [`Swarm objective: ${state.task}`] : []),
    `Current live workers (${live.length}/${SWARM_MAX_LIVE_WORKERS}): ${rosterSummary}`,
    "",
    "How to run this local swarm effectively:",
    `- Name the swarm once with \`${SWARM_TOOL_NAME}\` (\`action: "title"\`) for the status widget.`,
    `- Spawn specialized workers with \`${SWARM_TOOL_NAME}\` (\`action: "add"\`): give each worker a clear \`name\` and public \`brief\` describing what it owns and what done looks like. Use \`tasks\` or \`n\` to shard parallel work across \`<name>-1..k\`, and \`fork\` to pass recent conversation context when useful.`,
    `- Choose \`workspace\` carefully: keep the default \`"inherit"\` for readers, researchers, and verifiers; pass \`workspace: "share"\` for concurrent authors editing code at the same time so each gets an isolated local git worktree.`,
    `- Coordinate publicly via \`${SWARM_BOARD_TOOL_NAME}\`: mention \`@<name>\` to wake a \`waiting\` worker, or \`@all\` to address every peer. Idle workers stay asleep at zero token cost until mentioned.`,
    `- Workers run concurrently in the background and wake you with board updates when they mention \`@coordinator\` or settle. You may finish your current turn after spawning workers while they execute.`,
    `- Include a verification pass (e.g. a \`verifier\` worker or running checks yourself) before landing work. Merge or apply any changes from \`share\` worktree branches into the main checkout BEFORE calling \`${SWARM_TOOL_NAME}\` (\`action: "kill"\`), because killing a worker permanently deletes its \`share\` worktree.`,
    `- Kill finished workers with \`action: "kill"\` to free slots (max ${SWARM_MAX_LIVE_WORKERS} live workers) and clean up worktrees before presenting your final summary to the user.`,
  ].join("\n");
}

function syncSwarmTools(pi: ExtensionAPI, active: boolean): void {
  const current = pi.getActiveTools();
  const hasSwarm = current.includes(SWARM_TOOL_NAME);
  const hasBoard = current.includes(SWARM_BOARD_TOOL_NAME);
  if (active) {
    if (hasSwarm && hasBoard) return;
    const next = [...current];
    if (!hasSwarm) next.push(SWARM_TOOL_NAME);
    if (!hasBoard) next.push(SWARM_BOARD_TOOL_NAME);
    pi.setActiveTools(next);
    return;
  }
  if (!hasSwarm && !hasBoard) return;
  pi.setActiveTools(current.filter((name) => name !== SWARM_TOOL_NAME && name !== SWARM_BOARD_TOOL_NAME));
}

function updateSwarmWidget(
  ctx: ExtensionContext,
  state: SwarmBranchState,
  snapshot?: SwarmSnapshot,
): void {
  if (!ctx.hasUI) return;
  if (!state.active && !snapshot?.active) {
    ctx.ui.setWidget(SWARM_WIDGET_KEY, undefined);
    return;
  }
  ctx.ui.setWidget(SWARM_WIDGET_KEY, formatSwarmWidgetLines(state, snapshot), { placement: "aboveEditor" });
}

export function createSwarmExtension(options: SwarmExtensionOptions): InlineExtension {
  const { controller } = options;
  const now = options.now ?? (() => Date.now());

  return {
    name: SWARM_EXTENSION_NAME,
    hidden: true,
    replaceable: true,
    factory: (pi) => {
      let unsubscribeState: (() => void) | undefined;
      let subscribedSessionId: string | undefined;

      const readState = (ctx: ExtensionContext): SwarmBranchState =>
        reconstructSwarmBranchState(ctx.sessionManager.getBranch());

      const bindWidgetSubscription = (ctx: ExtensionContext) => {
        const sessionId = ctx.sessionManager.getSessionId();
        if (subscribedSessionId === sessionId && unsubscribeState) return;
        unsubscribeState?.();
        subscribedSessionId = sessionId;
        unsubscribeState = controller.subscribeStateChange(sessionId, (snapshot) => {
          updateSwarmWidget(ctx, readState(ctx), snapshot);
        });
      };

      pi.registerCommand("swarm", {
        description: "Coordinate a local multi-agent swarm on a shared message board",
        handler: async (rawArgs, ctx) => {
          const task = rawArgs.trim();
          const sessionId = ctx.sessionManager.getSessionId();
          const state = readState(ctx);
          const snapshot = controller.getSnapshot(sessionId);

          if (!task) {
            bindWidgetSubscription(ctx);
            updateSwarmWidget(ctx, state, snapshot);
            pi.sendMessage(
              {
                customType: SWARM_STATUS_MESSAGE_TYPE,
                content: formatSwarmStatusMessage(state, snapshot),
                display: true,
              },
              { triggerTurn: false },
            );
            return;
          }

          bindWidgetSubscription(ctx);
          const swarm = controller.ensureSwarm(sessionId);
          const timestamp = now();
          const record: SwarmRecord = {
            status: "active",
            task,
            ...(swarm.title ? { title: swarm.title } : state.title ? { title: state.title } : {}),
            startedAt: state.startedAt ?? timestamp,
          };
          pi.appendEntry(SWARM_ENTRY_TYPE, record);
          syncSwarmTools(pi, true);
          updateSwarmWidget(ctx, { active: true, task, title: record.title, startedAt: record.startedAt }, swarm.snapshot());

          pi.sendUserMessage(task, {
            expandPromptTemplates: false,
            ...(ctx.isIdle() ? {} : { deliverAs: "steer" }),
          });
        },
      });

      pi.registerCommand("swarm-stop", {
        description: "Stop the active local /swarm, kill all workers, and remove temporary worktrees",
        handler: async (_rawArgs, ctx) => {
          const sessionId = ctx.sessionManager.getSessionId();
          const state = readState(ctx);
          const hadSwarm = state.active || Boolean(controller.getSwarm(sessionId));
          await controller.stopSwarm(sessionId);
          if (hadSwarm) {
            const timestamp = now();
            const stopped: SwarmRecord = {
              status: "stopped",
              ...(state.task ? { task: state.task } : {}),
              ...(state.title ? { title: state.title } : {}),
              startedAt: state.startedAt ?? timestamp,
              stoppedAt: timestamp,
            };
            pi.appendEntry(SWARM_ENTRY_TYPE, stopped);
          }
          syncSwarmTools(pi, false);
          updateSwarmWidget(ctx, { active: false });
          if (ctx.hasUI) {
            ctx.ui.notify(hadSwarm ? "Local swarm stopped and workers cleaned up." : "No active swarm to stop.", "info");
          }
        },
      });

      pi.registerTool(defineTool({
        name: SWARM_TOOL_NAME,
        label: "Swarm",
        description: [
          "Manage the local multi-agent swarm working with you on the shared message board. ONLY call when the user invoked `/swarm` or this session already has an active swarm.",
          'Actions: "title" names the swarm; "models" lists available local models; "status" reports every member, model, workspace, and state (working/waiting/killed);',
          '"add" spawns a worker under `name` (or `<name>-1..k` via `n` or `tasks`), posts `brief` on the board as `@name`, and runs it concurrently (`workspace: "inherit"` shares cwd; `workspace: "share"` creates a local git worktree for concurrent authors; optional `fork` seeds context from an existing member or "coordinator"; max 20 live workers);',
          '"model" switches a waiting worker (or `<name>-<k>` group, "all", or yourself) to another model;',
          '"kill" permanently ends a worker and deletes its temporary `share` worktree (land/merge its changes first).',
        ].join(" "),
        defaultActive: false,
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
          model: Type.Optional(Type.String({ description: "Model id (provider/modelId or display name) for add or model action." })),
          workspace: Type.Optional(Type.Union([Type.Literal("inherit"), Type.Literal("share")], { description: "inherit shares cwd; share creates an isolated local git worktree." })),
          fork: Type.Optional(Type.String({ description: "Optional existing member name (or 'coordinator') whose recent conversation context to seed." })),
          title: Type.Optional(Type.String({ description: "Short swarm title for action='title'." })),
          all: Type.Optional(Type.Boolean({ description: "For action='models': list all configured models." })),
        }),
        async execute(toolCallId, params, _signal, _onUpdate, ctx) {
          const sessionId = ctx.sessionManager.getSessionId();
          const state = readState(ctx);
          if (!state.active && !controller.getSwarm(sessionId)) {
            return {
              content: [{ type: "text", text: "Swarm mode is not active. Wait for the user to start a swarm with /swarm." }],
              details: { error: "swarm_inactive" },
              isError: true,
            };
          }
          bindWidgetSubscription(ctx);
          const swarm = controller.ensureSwarm(sessionId);
          const typedParams = params as SwarmActionParams;
          const result = await swarm.executeSwarmAction(SWARM_COORDINATOR_NAME, toolCallId, typedParams);
          if (typedParams.action === "title" && !result.isError && swarm.title) {
            pi.appendEntry(SWARM_ENTRY_TYPE, {
              status: "active",
              ...(state.task ? { task: state.task } : {}),
              title: swarm.title,
              startedAt: state.startedAt ?? now(),
            } satisfies SwarmRecord);
          }
          updateSwarmWidget(ctx, readState(ctx), swarm.snapshot());
          return result;
        },
      }));

      pi.registerTool(defineTool({
        name: SWARM_BOARD_TOOL_NAME,
        label: "Swarm board",
        description:
          "Read the shared local swarm message board and optionally post a public message. Mention @<name> to wake a waiting worker or @all to address every live worker.",
        defaultActive: false,
        parameters: Type.Object({
          message: Type.Optional(Type.String({ minLength: 1, maxLength: SWARM_MAX_POST_LENGTH, description: "Public message to post on the board." })),
          after: Type.Optional(Type.Integer({ minimum: 0, description: "Only return posts with seq > after." })),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          const sessionId = ctx.sessionManager.getSessionId();
          const state = readState(ctx);
          if (!state.active && !controller.getSwarm(sessionId)) {
            return {
              content: [{ type: "text", text: "Swarm mode is not active. Wait for the user to start a swarm with /swarm." }],
              details: { error: "swarm_inactive" },
              isError: true,
            };
          }
          bindWidgetSubscription(ctx);
          const swarm = controller.ensureSwarm(sessionId);
          const result = await swarm.executeBoardAction(SWARM_COORDINATOR_NAME, params as SwarmBoardParams);
          updateSwarmWidget(ctx, readState(ctx), swarm.snapshot());
          return result;
        },
      }));

      const syncBranchState = (ctx: ExtensionContext) => {
        const sessionId = ctx.sessionManager.getSessionId();
        const state = readState(ctx);
        const live = controller.getSwarm(sessionId);
        const isActive = state.active || Boolean(live?.active);
        if (isActive) bindWidgetSubscription(ctx);
        syncSwarmTools(pi, isActive);
        updateSwarmWidget(ctx, state, live?.snapshot());
      };

      pi.on("session_start", (_event, ctx) => {
        syncBranchState(ctx);
      });

      pi.on("session_tree", (_event, ctx) => {
        syncBranchState(ctx);
      });

      pi.on("context", (event) => {
        const filtered = event.messages.filter(
          (msg) => !(msg.role === "custom" && msg.customType === SWARM_STATUS_MESSAGE_TYPE),
        );
        if (filtered.length === event.messages.length) return undefined;
        return { messages: filtered };
      });

      pi.on("before_agent_start", (event, ctx) => {
        const sessionId = ctx.sessionManager.getSessionId();
        const state = readState(ctx);
        const live = controller.getSwarm(sessionId);
        const isActive = state.active || Boolean(live?.active);
        if (isActive) {
          bindWidgetSubscription(ctx);
          syncSwarmTools(pi, true);
          const snapshot = live?.snapshot();
          event.systemPromptOptions.sections[SWARM_PROMPT_SECTION] = buildSwarmPromptSection(state, snapshot);
          updateSwarmWidget(ctx, state, snapshot);
        } else {
          syncSwarmTools(pi, false);
          delete event.systemPromptOptions.sections[SWARM_PROMPT_SECTION];
          updateSwarmWidget(ctx, { active: false });
        }
        return undefined;
      });

      pi.on("session_shutdown", async (_event, ctx) => {
        unsubscribeState?.();
        unsubscribeState = undefined;
        subscribedSessionId = undefined;
        await controller.stopSwarm(ctx.sessionManager.getSessionId());
      });
    },
  };
}

/**
 * Step aside when a user-installed extension registers `/swarm`, `/swarm-stop`,
 * `swarm`, or `swarm_board`, avoiding command/tool conflicts.
 */
export function preferUserSwarmExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  const hostIndex = base.extensions.findIndex((extension) => extension.path === SWARM_EXTENSION_PATH);
  if (hostIndex < 0) return base;

  const userOwners = base.extensions.filter((extension, index) => (
    index !== hostIndex
    && (
      SWARM_COMMAND_NAMES.some((commandName) => extension.commands.has(commandName))
      || SWARM_TOOL_NAMES.some((toolName) => extension.tools.has(toolName))
    )
  ));
  if (userOwners.length === 0) return base;

  const ownerPaths = new Set(userOwners.map((extension) => extension.path));
  const matchesConflict = (errorMessage: string, otherPath: string): boolean => (
    SWARM_COMMAND_NAMES.some((commandName) => (
      errorMessage === `Command "/${commandName}" conflicts with ${otherPath}`
      || errorMessage === `Command "${commandName}" conflicts with ${otherPath}`
    ))
    || SWARM_TOOL_NAMES.some((toolName) => errorMessage === `Tool "${toolName}" conflicts with ${otherPath}`)
  );

  return {
    ...base,
    extensions: base.extensions.filter((_, index) => index !== hostIndex),
    errors: base.errors.filter((error) => {
      if (error.path === SWARM_EXTENSION_PATH) {
        return ![...ownerPaths].some((ownerPath) => matchesConflict(error.error, ownerPath));
      }
      if (ownerPaths.has(error.path)) {
        return !matchesConflict(error.error, SWARM_EXTENSION_PATH);
      }
      return true;
    }),
  };
}
