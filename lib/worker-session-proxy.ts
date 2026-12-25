import { randomUUID } from "node:crypto";
import { AgentEventLog } from "./agent-event-log";
import type { AgentEventLike, ClientAssistantMessageEvent } from "./agent-event-wire";
import { isUuid } from "./cloud-delivery.ts";
import type { Server } from "./cloud-hosts.ts";
import { enabledServer } from "./cloud-delivery-sync.ts";
import { INITIAL_STREAMING_STATE, streamReducer } from "./streaming-message";
import type { AgentMessage } from "./types";
import {
  isWorkerStreamingBehavior, MIN_STREAMING_WORKER_VERSION, PROXY_IDLE_CLOSE_MS, TERMINAL_STATES, validSendImages, workerSessionId,
  type FollowFrame, type WorkerSessionProxy, type WorkerSessionRef,
} from "./worker-chat.ts";
import { syncWorkerSessionMirror } from "./worker-session-mirror.ts";
import { activeWorkerState, setWorkerRun, watchWorkerTask, workerRow } from "./worker-session-registry";
import { ServerEndpointChanged, WorkerStreamingPreflightError, workerFollow, workerSSH } from "./worker-ssh.ts";

type BoundProxy = WorkerSessionProxy & { readonly boundServer?: Server };
declare global {
  var __piWorkerProxies: Map<string, BoundProxy> | undefined;
}
const proxies = globalThis.__piWorkerProxies ??= new Map<string, BoundProxy>();

function rejected(message = "Worker prompt rejected") {
  return Object.assign(Error(message), { code: "prompt_rejected", accepted: false, status: 409 });
}

type Listener = (event: AgentEventLike, seq?: number) => void;

class ProxySession implements WorkerSessionProxy {
  readonly ref: WorkerSessionRef;
  private log = new AgentEventLog();
  private listeners = new Set<Listener>();
  private waiting = new Set<() => void>();
  private stream = INITIAL_STREAMING_STATE;
  private active = false;
  private admitting = false;
  private bytes = 0;
  private cursor?: { runKey: string; afterSeq: number };
  private expected?: string;
  private previousRun?: string;
  private settled?: AgentEventLike;
  private connection?: AbortController;
  // The replay cursor and its history watermark belong to this endpoint.
  private followServer?: Server;
  get boundServer() { return this.followServer; }
  private idle?: NodeJS.Timeout;
  private retry?: NodeJS.Timeout;
  private delay = 250;
  private resnapshot = false;

  constructor(ref: WorkerSessionRef) {
    this.ref = ref;
    const row = workerRow(ref);
    this.active = !row?.finished && activeWorkerState(row?.state);
    this.expected = row?.runKey;
    watchWorkerTask(ref, {
      tracking: () => !!this.connection || !!this.retry || this.admitting,
      update: next => {
        if (this.admitting && !next.finished) return;
        const running = !next.finished && activeWorkerState(next.state);
        if (running === this.active && next.runKey === this.expected) return;
        this.close();
        this.active = running;
        if (this.expected !== next.runKey) this.previousRun = this.expected;
        this.expected = next.runKey;
        this.cursor = undefined;
        if (!running) this.followServer = undefined;
        this.settled = undefined;
        this.stream = INITIAL_STREAMING_STATE;
        if (running && this.listeners.size) {
          this.emit({ type: "agent_start" });
          this.resnapshot = true;
          this.start();
        }
      },
    });
  }

  get streamingMessage() { return this.stream.streamingMessage; }
  get isStreaming() { return this.stream.isStreaming; }
  get eventEpoch() { return this.log.epoch; }
  get lastEventSeq() { return this.log.lastSeq; }
  eventsSince(epoch: string, seq: number) {
    const replay = this.log.since(epoch, seq);
    if (!replay && this.active) {
      // createAgentEventStream subscribes synchronously after eventsSince.
      // A snapshot alone cannot repair missed completed messages.
      queueMicrotask(() => {
        if (!this.active || !this.listeners.size) return;
        this.close();
        this.resnapshot = true;
        this.start();
      });
    }
    return replay;
  }
  visibleBytes() { return this.bytes; }
  isRunning() { return this.active || this.admitting; }
  runState() {
    return { isRunning: this.isRunning(), isAgentRunActive: this.active, isStreaming: this.isStreaming,
      isPromptRunning: this.admitting, isCompacting: false, isBashRunning: false };
  }

  private emit(event: AgentEventLike) {
    const seq = this.log.append(event);
    for (const listener of this.listeners) listener(event, seq);
  }

  private reload() {
    // agent_end reloads the transcript without settling the prompt. Restore
    // the current bubble after the hook clears its streaming reducer.
    this.emit({ type: "agent_end" });
    if (this.streamingMessage) this.emit({ type: "message_start", message: this.streamingMessage });
  }

  onEvent(listener: Listener) {
    clearTimeout(this.idle);
    this.idle = undefined;
    this.listeners.add(listener);
    this.start();
    return () => {
      this.listeners.delete(listener);
      this.scheduleClose();
    };
  }

  private scheduleClose() {
    if (!this.listeners.size && !this.idle && (this.connection || this.retry)) {
      this.idle = setTimeout(() => this.close(), PROXY_IDLE_CLOSE_MS);
      this.idle.unref();
    }
  }

  private close() {
    clearTimeout(this.idle);
    clearTimeout(this.retry);
    this.idle = this.retry = undefined;
    this.connection?.abort();
    this.connection = undefined;
  }

  async ready(waitMs: number) {
    if (!this.active) return;
    this.start();
    this.scheduleClose();
    if (this.cursor && !this.resnapshot && this.hasHeader) return;
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); this.waiting.delete(done); resolve(); };
      const timer = setTimeout(done, waitMs);
      this.waiting.add(done);
    });
  }

  private hasHeader = false;
  private start() {
    if (!this.active || this.connection || this.retry) return;
    const controller = this.connection = new AbortController();
    this.hasHeader = false;
    void this.follow(controller.signal).catch(() => {
      // Only a terminal frame proves completion. SSH and mirror errors retry.
    }).finally(() => {
      if (this.connection !== controller) return;
      this.connection = undefined;
      if (!this.active) return;
      this.retry = setTimeout(() => { this.retry = undefined; this.start(); }, this.delay);
      this.retry.unref();
      this.delay = Math.min(30_000, this.delay * 2);
    });
  }

  private async sync(server: Server, bytes: number, signal: AbortSignal) {
    const result = await syncWorkerSessionMirror(this.ref, { server, signal, minBytes: bytes });
    signal.throwIfAborted();
    if (result.size < bytes) throw Error("Incomplete worker history");
  }

  private async follow(signal: AbortSignal) {
    const selected = this.followServer ?? await enabledServer(this.ref.serverId);
    signal.throwIfAborted();
    if (!selected) throw Error("Worker unavailable");
    const server = this.followServer ??= selected;
    const resume = this.resnapshot ? undefined : this.cursor;
    await workerFollow(server, { id: this.ref.taskId, ...resume }, async frame => {
      signal.throwIfAborted();
      if (!this.active) return;
      if (frame.kind === "header") {
        if (frame.runKey === this.previousRun && frame.runKey !== this.expected) throw Error("Stale worker run");
        // A same-run reconnect replays from our committed cursor. Its newer
        // snapshot includes events we have not forwarded yet: applying both
        // would duplicate deltas and expose message_end too early.
        if (frame.runKey !== resume?.runKey) {
          const repair = this.resnapshot || !!resume || !!this.listeners.size;
          if (repair && frame.bytes) await this.sync(server, frame.bytes, signal);
          const missedStart = !this.expected && this.resnapshot && frame.seq > 0;
          if (missedStart) this.emit({ type: "agent_start" });
          this.expected = frame.runKey;
          this.cursor = { runKey: frame.runKey, afterSeq: frame.seq };
          this.bytes = frame.bytes;
          this.stream = frame.streaming
            ? streamReducer(INITIAL_STREAMING_STATE, { type: "snapshot", message: frame.streaming as unknown as AgentMessage })
            : INITIAL_STREAMING_STATE;
          if (repair && (frame.bytes || (this.resnapshot && !missedStart))) this.reload();
          else if (this.listeners.size && this.streamingMessage) this.emit({ type: "message_start", message: this.streamingMessage });
          this.resnapshot = false;
        }
        // A run that already ended (it ran unwatched) is settled by the end frame
        // that follows. Keep readers waiting until then, so a page opened right
        // after the read is told "idle", not "running" followed by a stale
        // settle and completion (real phone, 2026-12-18).
        if (TERMINAL_STATES.includes(frame.state as never)) return;
        this.hasHeader = true;
        for (const done of this.waiting) done();
        return;
      }
      if (frame.kind === "heartbeat") { this.delay = 250; return; }
      if (frame.kind === "error" || !this.cursor) throw Error("Worker unavailable");
      if (frame.kind === "end") {
        await this.finish(server, frame, signal);
        return;
      }
      if (frame.seq <= this.cursor.afterSeq) return;
      if (frame.kind === "gap") {
        this.resnapshot = true;
        throw Error("Worker snapshot required");
      }
      const { event } = frame;
      if (event.type === "agent_end") await this.sync(server, frame.bytes, signal);
      this.delay = 250;
      this.cursor.afterSeq = frame.seq;
      this.bytes = frame.bytes;
      if (event.type === "agent_settled") { this.settled = event; return; }
      if (event.type === "agent_start") this.stream = streamReducer(this.stream, { type: "start" });
      if (event.type === "message_start" && event.message) {
        this.stream = streamReducer(this.stream, { type: "snapshot", message: event.message as AgentMessage });
      }
      if (event.type === "message_update" && event.assistantMessageEvent) {
        this.stream = streamReducer(this.stream, { type: "delta", event: event.assistantMessageEvent as ClientAssistantMessageEvent });
      }
      if (event.type === "message_end" || event.type === "agent_end") this.stream = INITIAL_STREAMING_STATE;
      this.emit(event);
    }, { signal });
  }

  private async finish(server: Server, frame: Extract<FollowFrame, { kind: "end" }>, signal: AbortSignal) {
    await this.sync(server, frame.bytes, signal);
    signal.throwIfAborted();
    this.bytes = frame.bytes;
    this.stream = INITIAL_STREAMING_STATE;
    this.active = false;
    this.close();
    this.followServer = undefined;
    const aborted = frame.state === "stopped" || this.settled?.aborted === true;
    if (frame.state === "failed") this.emit({ type: "prompt_error", errorMessage: "Pi could not complete this turn." });
    this.emit({ ...this.settled, type: "agent_settled", aborted });
    this.emit({ type: "prompt_done", aborted });
    setWorkerRun(this.ref, frame.state, this.expected, frame.bytes);
    this.hasHeader = true;
    for (const done of this.waiting) done();
  }

  async send(command: { type: string; [key: string]: unknown }) {
    const { type, message = "", images, streamingBehavior } = command;
    const row = workerRow(this.ref);
    if (type === "get_state") {
      const model = row?.model;
      const split = model?.indexOf("/") ?? -1;
      return { ...this.runState(), streamingMessage: this.streamingMessage, queuedMessages: null, contextUsage: null,
        extensionStatuses: [], extensionWidgets: [],
        model: model && { provider: model.slice(0, split), id: model.slice(split + 1) } };
    }
    if (type === "abort") {
      const selected = this.followServer ?? await enabledServer(this.ref.serverId);
      const server = this.followServer ?? selected;
      if (!server) throw Error("Worker unavailable");
      const result = await workerSSH(server, { action: "stop", id: this.ref.taskId }).catch(() => null);
      if (!result || result.id !== this.ref.taskId) throw Error("Worker stop failed");
      return {};
    }
    if (type !== "prompt") throw Object.assign(Error("Unsupported worker command"), { status: 409, code: "worker_session" });
    // The Worker decides whether the task is still running. Our `active` can
    // lag a turn nobody followed, or an end frame still syncing the mirror.
    const streaming = isWorkerStreamingBehavior(streamingBehavior);
    if (this.admitting || row?.finished || row?.workerOutdated || (!streaming && streamingBehavior !== undefined) ||
      typeof message !== "string" || Buffer.byteLength(message) > 256 * 1024 || !validSendImages(images)
      || (!message.trim() && !(Array.isArray(images) && images.length))) throw rejected();

    const expectedRunKey = this.expected ?? row?.runKey;
    if (!streaming) this.admitting = true;
    try {
      const selected = this.followServer ?? await enabledServer(this.ref.serverId);
      const server = this.followServer ?? selected;
      if (!server) throw rejected();
      const requestId = isUuid(command.requestId) ? command.requestId : randomUUID();
      const req = { action: "send", id: this.ref.taskId, prompt: message, images, requestId,
        ...(streaming ? { streamingBehavior, expectedRunKey } : {}) };
      const result = await workerSSH(server, req).catch(async first => {
        if (first instanceof ServerEndpointChanged) throw rejected();
        const neverSent = first instanceof WorkerStreamingPreflightError;
        const retry = await workerSSH(server, req).catch(second => {
          if (neverSent && (second instanceof WorkerStreamingPreflightError || second instanceof ServerEndpointChanged)) {
            throw rejected("Could not verify Worker version");
          }
          throw Error("Worker submission unconfirmed");
        });
        // A later probe or refusal (e.g. the run has since changed) does not
        // prove that the first attempt failed to enqueue this request.
        if (streaming && !neverSent && retry.id !== req.id) throw Error("Worker submission unconfirmed");
        return retry;
      });
      if (streaming) {
        if (result.code === "worker_outdated") throw rejected(`Update Worker to ${MIN_STREAMING_WORKER_VERSION}`);
        if (result.id === undefined && typeof result.error === "string") throw rejected();
        if (result.id !== req.id || !isUuid(result.runKey) || (expectedRunKey && result.runKey !== expectedRunKey)) {
          throw Error("Worker submission unconfirmed");
        }
        // This reply only acknowledges queueing. Follow is the sole authority
        // on live events and completion, including an end racing this reply.
        return { accepted: true, runKey: result.runKey };
      }
      if (result.id !== req.id || workerRow(this.ref)?.finished) throw rejected();
      // Accepted, so the previous run is over. Drop a follow still on it: its
      // late end frame must not settle the run that starts now.
      this.close();
      this.followServer = server;
      this.active = true;
      this.previousRun = this.expected;
      this.expected = isUuid(result.runKey) ? result.runKey : undefined;
      this.cursor = this.expected ? { runKey: this.expected, afterSeq: 0 } : undefined;
      this.settled = undefined;
      this.hasHeader = false;
      this.resnapshot = !this.cursor;
      this.admitting = false;
      setWorkerRun(this.ref, "starting", this.expected);
      if (this.listeners.size) this.start();
      return { accepted: true };
    } finally { if (!streaming) this.admitting = false; }
  }
}

export function getWorkerSessionProxy(ref: WorkerSessionRef): BoundProxy {
  const id = workerSessionId(ref);
  let proxy = proxies.get(id);
  if (!proxy) proxies.set(id, proxy = new ProxySession(ref));
  return proxy;
}

export function peekWorkerSessionProxy(ref: WorkerSessionRef): BoundProxy | undefined {
  return proxies.get(workerSessionId(ref));
}
