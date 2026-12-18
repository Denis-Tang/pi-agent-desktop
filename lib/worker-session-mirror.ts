// P2 skeleton: job B1 implements the byte mirror of a Worker session.jsonl.
import type { WorkerSessionRef } from "./worker-chat";

export interface MirrorResult {
  /** The local mirror, or null when nothing was ever mirrored (show an empty transcript; never open it with the SDK). */
  path: string | null;
  /** Mirrored bytes (complete JSONL lines only). */
  size: number;
  offline: boolean;
}

/** Bring the mirror up to date (at least `minBytes` when given); see the design doc, section 3. */
export async function syncWorkerSessionMirror(
  ref: WorkerSessionRef,
  options?: { signal?: AbortSignal; waitMs?: number; minBytes?: number },
): Promise<MirrorResult> {
  void ref; void options;
  throw new Error("P2: worker session mirror not implemented");
}
