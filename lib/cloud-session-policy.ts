import { join } from "node:path";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
  type AgentSessionServices,
  type CreateAgentSessionFromServicesOptions,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

const CLOUD_SYSTEM_PROMPT = [
  "You are a coding assistant working on a remote Debian task.",
  "Only the remote_* tools are available; they run on the bound remote task and start in its repository root. Use paths relative to that root; never use absolute paths or traverse above it.",
  "The session's local cwd is bookkeeping only, not a tool path. The local host, local references, shell commands entered in the chat, extensions, and MCP are unavailable.",
].join("\n");

class CloudResourceLoader extends DefaultResourceLoader {
  override getSystemPrompt(): string { return CLOUD_SYSTEM_PROMPT; }
  // Even a default reload with noExtensions still resolves configured packages.
  override async reload(): Promise<never> { throw new Error("Cloud task sessions do not load resources"); }
}

export async function createCloudSessionServices(cwd: string, agentDir: string): Promise<AgentSessionServices> {
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    allowModelNetwork: false,
  });
  // An un-reloaded loader exposes empty extensions, skills, templates, themes and context files.
  const resourceLoader = new CloudResourceLoader({ cwd, agentDir, settingsManager, noContextFiles: true });
  return { cwd, agentDir, settingsManager, modelRuntime, resourceLoader, diagnostics: [] };
}

export async function createCloudAgentSession(
  options: Omit<CreateAgentSessionFromServicesOptions, "tools" | "noTools" | "excludeTools" | "customTools">,
  bridgeTools: readonly ToolDefinition[],
): ReturnType<typeof createAgentSessionFromServices> {
  // The SDK filters customTools through `tools`, too. A namespaced allowlist
  // excludes the local built-ins and suppresses replay of the transcript's tools.
  const customTools = bridgeTools.map((tool) => {
    const name = `remote_${tool.name}`;
    return { ...tool, name, label: name };
  });
  const tools = customTools.map((tool) => tool.name);
  const allowed = new Set(tools);
  const created = await createAgentSessionFromServices({ ...options, tools, customTools });
  const registered = created.session.getAllTools();
  const active = created.session.getActiveToolNames();
  if (registered.length !== tools.length || registered.some((tool) => !allowed.has(tool.name) || tool.sourceInfo?.source !== "sdk")
    || active.length !== tools.length || active.some((name) => !allowed.has(name))) {
    await created.session.dispose();
    throw new Error("Could not install the isolated cloud tool loadout");
  }
  // pi updates structured sections on the next turn but replays old opaque
  // system text and intermediate tool declarations. Keep only the SDK's current
  // sections and the remote loadout in provider requests, without rewriting history.
  const agent = created.session.agent;
  const transform = agent.transformContext;
  agent.transformContext = async (messages, signal) => {
    const context = transform ? await transform(messages, signal) : messages;
    const system = getCurrentSystemMessage(context.filter((message) => message.role === "system"));
    if (!system) return context;
    return [
      { ...system, content: "", toolsAdded: system.toolsAdded?.filter((tool) => allowed.has(tool.name)) },
      ...context.filter((message) => message.role !== "system"),
    ];
  };
  return created;
}

const CLOUD_RPC_COMMANDS = new Set([
  "prompt", "steer", "follow_up", "queue_composer", "take_composer_message", "send_composer_message", "clear_queue",
  "get_state", "get_tools", "get_commands", "get_session_stats", "get_last_assistant_text",
  "set_model", "set_thinking_level", "set_session_name", "set_steering_mode", "set_follow_up_mode",
  "abort", "abort_retry", "compact", "abort_compaction", "set_auto_compaction", "set_auto_retry",
]);

export function assertCloudRpcCommand(type: string): void {
  if (!CLOUD_RPC_COMMANDS.has(type)) throw new Error("This command is unavailable in cloud task sessions.");
}

export function assertCloudPromptText(text: unknown): void {
  if (typeof text !== "string") throw new Error("Cloud task messages must be text.");
  if (text.trimStart().startsWith("!")) throw new Error("Local shell commands are unavailable in cloud task sessions.");
  // The composer expands #session mentions before RPC. Do not accept that
  // framed transcript as a cloud prompt. Unexpanded paths/mentions are just text.
  if (/<referenced-session\b/i.test(text)) throw new Error("Local session references are unavailable in cloud task sessions.");
}
