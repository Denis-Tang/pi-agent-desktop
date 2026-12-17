import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MAX_SWARM_TASK as MAX_TASK } from "./cloud-prompt";
import { assertCloudPromptText, CLOUD_SWARM_BOARD, CLOUD_SWARM_RUN } from "./cloud-session-policy";

const MAX_MEMBERS = 4;
const MAX_MEMBER_RUNS = 3;
const MAX_BOARD_POSTS = 64;
const MAX_POST = 1_000;
const TEAM_TIMEOUT = 10 * 60_000;
const NAME = /^[a-z][a-z0-9-]{0,23}$/;
const RESERVED = new Set(["all", "leader"]);

export type SwarmOutcome = { status: "completed" | "failed" | "aborted"; result?: string; error?: string };
type BoardPost = { seq: number; from: string; text: string };
type Assignment = { name: string; task: string };
type SwarmSnapshot = {
  active: boolean;
  members: (Assignment & { sessionId?: string; status: string })[];
  posts: BoardPost[];
};

declare global {
  var __piCloudSwarmSnapshots: Map<string, SwarmSnapshot> | undefined;
}

function snapshots() {
  return globalThis.__piCloudSwarmSnapshots ??= new Map();
}

export function cloudSwarmSnapshot(sessionId: string): SwarmSnapshot | undefined {
  const snapshot = globalThis.__piCloudSwarmSnapshots?.get(sessionId);
  return snapshot && structuredClone(snapshot);
}

export type SwarmMemberOptions = Assignment & {
  toolCallId: string;
  signal: AbortSignal;
  board: ReturnType<SwarmTeam["boardTool"]>;
};

type OpenMember = (options: SwarmMemberOptions) => Promise<{
  sessionId: string;
  run(prompt: string): Promise<SwarmOutcome>;
  close(): Promise<void>;
}>;

type Member = SwarmSnapshot["members"][number] & {
  turns: number;
  handle?: Awaited<ReturnType<OpenMember>>;
  pending: BoardPost[];
  work?: Promise<void>;
  outcome?: SwarmOutcome;
};

function textResult(data: object) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], details: data };
}

function boundedTask(task: string): string {
  const value = task.trim();
  if (!value || value.length > MAX_TASK) throw new Error(`A swarm task must contain 1 to ${MAX_TASK} characters.`);
  assertCloudPromptText(value);
  return value;
}

function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
    if (signal.aborted) aborted();
  });
}

function boardDefinition(execute: (id: string, params: { message?: string; after?: number }, signal?: AbortSignal) => Promise<ReturnType<typeof textResult>>) {
  return defineTool({
    name: CLOUD_SWARM_BOARD,
    label: "Swarm board",
    description: "Read the shared board and member assignments. Optionally publish a message. @name asks a coworker to act; @all asks all other members. Use @verifier to request review if that member exists. Mentions can wake idle members, with a strict round limit. Use mentions only for new work, not acknowledgements. The leader should summarize the results.",
    parameters: Type.Object({ message: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_POST })), after: Type.Optional(Type.Integer({ minimum: 0 })) }),
    execute,
  });
}

class SwarmTeam {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly members = new Map<string, Member>();
  private readonly posts: BoardPost[] = [];
  private readonly timer: ReturnType<typeof setTimeout>;
  private dispatching = false;

  constructor(private readonly parentId: string, private readonly goal: string, private readonly open: OpenMember, onTimeout: () => void) {
    this.publish();
    this.timer = setTimeout(() => {
      this.cancel("Cloud swarm time limit reached.");
      onTimeout();
    }, TEAM_TIMEOUT);
    this.timer.unref?.();
  }

  private roster() {
    return [...this.members.values()].map(({ name, task, status, sessionId }) => ({ name, task, status, sessionId }));
  }

  private publish() {
    const store = snapshots();
    // Keep active teams and a small amount of recent completed UI data, not session handles.
    store.delete(this.parentId);
    store.set(this.parentId, { active: !this.signal.aborted, members: this.roster(), posts: [...this.posts] });
    while (store.size > 32) {
      const stale = [...store].find(([, snapshot]) => !snapshot.active)?.[0];
      if (!stale) break;
      store.delete(stale);
    }
  }

  cancel(reason: string) {
    if (this.signal.aborted) return;
    clearTimeout(this.timer);
    this.controller.abort(new DOMException(reason, "AbortError"));
    for (const member of this.members.values()) {
      member.pending = [];
      if (member.work) member.status = "aborted";
      void member.handle?.close().catch(() => undefined);
    }
    this.publish();
  }

  private collect() {
    return this.roster().map((member) => ({ ...member, ...this.members.get(member.name)?.outcome }));
  }

  private async wait(signal?: AbortSignal) {
    const combined = signal ? AbortSignal.any([signal, this.signal]) : this.signal;
    for (;;) {
      combined.throwIfAborted();
      const active = [...this.members.values()].flatMap((member) => member.work ?? []);
      if (!active.length) return;
      await untilAbort(Promise.all(active), combined);
    }
  }

  private start(member: Member, toolCallId: string, assignment?: string) {
    if (this.signal.aborted || member.work || member.turns >= MAX_MEMBER_RUNS) return;
    const posts = member.pending.splice(0);
    const prompt = assignment
      ? `Team goal:\n${this.goal}\n\nYour assignment as @${member.name}:\n${assignment}`
      : `You were mentioned on the shared team board. Respond to these messages if work is needed, then report briefly:\n${JSON.stringify(posts)}`;
    member.turns++;
    member.status = member.handle ? "running" : "starting";
    member.outcome = undefined;
    member.work = Promise.resolve().then(async () => {
      try {
        this.signal.throwIfAborted();
        member.handle ??= await this.open({ name: member.name, task: member.task, toolCallId, signal: this.signal, board: this.boardTool(member.name) });
        member.sessionId = member.handle.sessionId;
        this.signal.throwIfAborted();
        member.status = "running";
        this.publish();
        member.outcome = await member.handle.run(prompt);
      } catch {
        member.outcome = this.signal.aborted ? { status: "aborted" } : { status: "failed", error: "Could not start or run the cloud swarm member." };
      } finally {
        member.work = undefined;
        member.status = this.signal.aborted ? "aborted" : member.outcome?.status ?? "failed";
        if (this.signal.aborted) void member.handle?.close().catch(() => undefined);
        else if (member.pending.length && member.turns < MAX_MEMBER_RUNS && member.outcome?.status === "completed") this.start(member, toolCallId);
        else member.pending = [];
        if (!this.signal.aborted) this.publish();
      }
    });
    this.publish();
  }

  async run(requests: Assignment[], toolCallId: string, signal?: AbortSignal) {
    this.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (this.dispatching) throw new Error("Call remote_swarm_run once per batch with all assignments.");
    if (requests.length < 1 || requests.length > MAX_MEMBERS) throw new Error(`A batch needs 1–${MAX_MEMBERS} assignments.`);
    const assignments = requests.map(({ name, task }) => ({ name, task: boundedTask(task) }));
    const names = new Set<string>();
    for (const { name } of assignments) {
      if (!NAME.test(name) || RESERVED.has(name) || names.has(name)) throw new Error("Use distinct lowercase member names (e.g. verifier); leader and all are reserved.");
      names.add(name);
      const member = this.members.get(name);
      if (member?.work) throw new Error(`@${name} is already working.`);
      if (member && member.turns >= MAX_MEMBER_RUNS) throw new Error(`@${name} has reached the swarm round limit.`);
    }
    if (new Set([...names, ...this.members.keys()]).size > MAX_MEMBERS) throw new Error(`A swarm can have at most ${MAX_MEMBERS} members.`);
    this.dispatching = true;
    try {
      for (const { name, task } of assignments) {
        const member = this.members.get(name) ?? { name, task, status: "starting", turns: 0, pending: [] };
        member.task = task;
        this.members.set(name, member);
        this.start(member, toolCallId, task);
      }
      await this.wait(signal);
      return textResult({ members: this.collect(), posts: this.posts.slice(-12) });
    } finally {
      this.dispatching = false;
    }
  }

  boardTool(from: string) {
    return boardDefinition((id, params, signal) => this.board(from, id, params, signal));
  }

  async board(from: string, id: string, { message, after }: { message?: string; after?: number }, signal?: AbortSignal) {
    this.signal.throwIfAborted();
    signal?.throwIfAborted();
    const text = message?.trim();
    const woken: string[] = [];
    if (text) {
      if (text.length > MAX_POST || this.posts.length >= MAX_BOARD_POSTS) throw new Error("Swarm board capacity reached.");
      assertCloudPromptText(text);
      const post = { seq: this.posts.length + 1, from, text };
      this.posts.push(post);
      const mentions = new Set([...text.matchAll(/(?:^|[^\w@])@([a-z][a-z0-9-]*)(?![\w-])/gi)].map((m) => m[1].toLowerCase()));
      for (const member of this.members.values()) {
        if (member.name === from || member.turns >= MAX_MEMBER_RUNS || (!mentions.has("all") && !mentions.has(member.name))) continue;
        if (!member.work && member.status !== "completed") continue;
        member.pending.push(post);
        woken.push(member.name);
        this.start(member, id);
      }
      this.publish();
    }
    // A member must never wait for another member (which might be waiting for it).
    if (from === "leader" && woken.length) await this.wait(signal);
    const posts = this.posts.filter((post) => after === undefined || post.seq > after).slice(0, 12);
    return textResult({ members: from === "leader" ? this.collect() : this.roster(), posts, next: posts.at(-1)?.seq ?? after ?? 0, woken });
  }
}

/** The tool registrations are inert until the wrapper admits a fresh explicit /swarm prompt. */
export class CloudSwarm {
  private team?: SwarmTeam;

  constructor(private readonly open: OpenMember) {}

  begin(sessionId: string, task: string, onTimeout: () => void): AbortSignal {
    if (this.team) throw new Error("A cloud swarm is already active.");
    this.team = new SwarmTeam(sessionId, boundedTask(task), this.open, onTimeout);
    return this.team.signal;
  }

  cancel() { this.team?.cancel("Cloud swarm stopped."); }

  finish() {
    this.team?.cancel("Cloud swarm finished.");
    this.team = undefined;
  }

  private requireTeam() {
    if (!this.team) throw new Error("Send /swarm <task> to enable a cloud team for this turn.");
    return this.team;
  }

  tools() {
    return [defineTool({
      name: CLOUD_SWARM_RUN,
      label: "Run cloud swarm",
      description: "Assign distinct tasks to named members in one parallel batch and wait for their results. Use an independent verifier for a review when appropriate. Reuse an idle name to continue its session. Check the board and report the completed work and verification to the user. Members share the same remote files; avoid overlapping writes.",
      parameters: Type.Object({ members: Type.Array(Type.Object({ name: Type.String({ pattern: NAME.source }), task: Type.String({ minLength: 1, maxLength: MAX_TASK }) }), { minItems: 1, maxItems: MAX_MEMBERS }) }),
      execute: (id, { members }, signal) => this.requireTeam().run(members, id, signal),
    }), boardDefinition((id, params, signal) => this.requireTeam().board("leader", id, params, signal))];
  }
}
