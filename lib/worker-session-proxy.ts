// P2 skeleton: job B1 implements the per-session proxy (one globalThis singleton per session).
import type { WorkerSessionProxy, WorkerSessionRef } from "./worker-chat";

/** The proxy of a Worker session, created on first use. */
export function getWorkerSessionProxy(ref: WorkerSessionRef): WorkerSessionProxy {
  void ref;
  throw new Error("P2: worker session proxy not implemented");
}

/** The proxy if one exists, without creating it (reads of an idle session need none). */
export function peekWorkerSessionProxy(ref: WorkerSessionRef): WorkerSessionProxy | undefined {
  void ref;
  return undefined;
}
