import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getAgentDir, SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { cloudSwarmFileTools, createCloudAgentSession, createCloudSessionServices } from "./cloud-session-policy";
import { createCloudTools } from "./cloud-tools";
import { SUBAGENT_META_TYPE, SUBAGENT_RESULT_TYPE, SUBAGENT_STATUS_TYPE } from "./subagents";
import type { SwarmMemberOptions, SwarmOutcome } from "./cloud-swarm";
import type { SessionEntry } from "./types";

const MEMBER_ENTRY = "pi-web:cloud-swarm-member";
const MAX_TURNS = 10;
const RESULT_LIMIT = 4_000;

/** A swarm member may never become a cloud leader (or a local session) on reopen. */
export function isCloudSwarmMember(entries: readonly SessionEntry[], task: string | undefined): boolean {
  const marker = entries.find((entry) => entry.type === "custom" && entry.customType === MEMBER_ENTRY);
  if (!marker || marker.type !== "custom") return false;
  const data = marker.data as { version?: number; task?: string } | undefined;
  if (!task || data?.version !== 1 || data.task !== task) throw new Error("Invalid cloud swarm member binding.");
  return true;
}

export async function openCloudSwarmMember(
  parent: AgentSession,
  task: string,
  { name, task: assignment, toolCallId, signal, board }: SwarmMemberOptions,
  register: (session: AgentSession, signal: AbortSignal) => { close(): Promise<void>; changed(): void },
) {
  signal.throwIfAborted();
  const sessionManager = SessionManager.create(parent.sessionManager.getCwd(), parent.sessionManager.getSessionDir(), { parentSession: parent.sessionFile });
  const services = await createCloudSessionServices(sessionManager.getCwd(), getAgentDir(), { modelRuntime: parent.modelRuntime });
  signal.throwIfAborted();
  if (!parent.model) throw new Error("No cloud swarm model selected.");
  // The sidebar probes only the first entry after the header for a relation.
  sessionManager.appendCustomEntry(SUBAGENT_META_TYPE, {
    version: 1,
    parentSessionId: parent.sessionId,
    parentSessionPath: parent.sessionFile ?? "",
    parentToolCallId: toolCallId,
    profile: name,
    description: name,
    task: assignment,
    runInBackground: false,
    createdAt: new Date().toISOString(),
  });
  sessionManager.appendCustomEntry(MEMBER_ENTRY, { version: 1, task });
  sessionManager.appendSessionInfo(name);
  const { session } = await createCloudAgentSession({ services, sessionManager, model: parent.model, thinkingLevel: parent.thinkingLevel },
    [...cloudSwarmFileTools(createCloudTools(task)), board].map((tool) => ({
      ...tool,
      execute: (id, params, sdkSignal, onUpdate, ctx) => {
        signal.throwIfAborted();
        return tool.execute(id, params, sdkSignal ? AbortSignal.any([signal, sdkSignal]) : signal, onUpdate, ctx);
      },
    })));
  let wrapper: ReturnType<typeof register>;
  try {
    signal.throwIfAborted();
    // Persist the relation even if the member is stopped before its first assistant message.
    const file = sessionManager.getSessionFile()!;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, [sessionManager.getHeader(), ...sessionManager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n", { flag: "wx" });
    sessionManager.setSessionFile(file);
    session.setAutoRetryEnabled(false);
    wrapper = register(session, signal);
    wrapper.changed();
  } catch (error) {
    await session.dispose();
    throw error;
  }

  let work: Promise<SwarmOutcome> | undefined;
  let closing: Promise<void> | undefined;
  async function run(prompt: string): Promise<SwarmOutcome> {
    signal.throwIfAborted();
    const turnHook = session.agent.finishTurn;
    let turns = 0;
    let exhausted = false;
    session.agent.finishTurn = async (turn, runSignal) => {
      const decision = await turnHook?.(turn, runSignal);
      if (++turns >= MAX_TURNS && turn.message.stopReason === "toolUse") {
        exhausted = true;
        return { action: "end" };
      }
      return decision ?? undefined;
    };
    const stop = () => { void session.abort().catch(() => undefined); };
    signal.addEventListener("abort", stop, { once: true });
    // Abort can land during SDK prompt preflight, before an agent abort signal exists.
    const unsubscribe = session.subscribe((event) => { if (event.type === "agent_start" && signal.aborted) stop(); });
    const before = sessionManager.getEntries().length;
    let outcome: SwarmOutcome;
    try {
      sessionManager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "running" });
      wrapper.changed();
      await session.prompt(prompt, { expandPromptTemplates: false });
      const last = sessionManager.getEntries().slice(before).findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
      const reason = last?.type === "message" && last.message.role === "assistant" ? last.message.stopReason : undefined;
      const result = reason ? session.getLastAssistantText()?.slice(0, RESULT_LIMIT) : undefined;
      outcome = signal.aborted || reason === "aborted" ? { status: "aborted" }
        : exhausted ? { status: "failed", error: "Member turn limit reached.", result }
        : !reason || reason === "error" ? { status: "failed", error: "Member model did not complete the assignment.", result }
        : { status: "completed", result };
    } catch {
      outcome = signal.aborted ? { status: "aborted" } : { status: "failed", error: "The cloud member could not run its assignment." };
    } finally {
      signal.removeEventListener("abort", stop);
      unsubscribe();
      session.agent.finishTurn = turnHook;
    }
    sessionManager.appendCustomEntry(SUBAGENT_RESULT_TYPE, { version: 1, ...outcome, completedAt: new Date().toISOString() });
    wrapper.changed();
    return outcome;
  }

  return {
    sessionId: session.sessionId,
    run: (prompt: string) => (work = run(prompt)),
    close: () => closing ??= (async () => {
      try { await work; } finally { await wrapper.close(); }
    })(),
  };
}
