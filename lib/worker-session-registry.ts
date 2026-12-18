// P2 skeleton (docs/agents/cloud-workspaces.md#p2-正式云聊天): job B1 implements
// these against the local cache; until then they are inert (no Worker sessions).
// Signatures are fixed; job B2 builds the entry points against them.
import type { WorkerSessionInfo, WorkerSessionRef } from "./worker-chat";

/** parseWorkerSessionId() plus: the task is in the local cache of a saved server (no SSH). */
export async function workerSessionRef(id: string): Promise<WorkerSessionRef | undefined> {
  void id;
  return undefined;
}

/** Rows for GET /api/sessions (local cache only; schedules a throttled background refresh). */
export async function listWorkerSessions(): Promise<(WorkerSessionInfo & { id: string })[]> {
  return [];
}

/** Desktop ids of starting/running Worker sessions, for /api/agent/running and its events stream. */
export function runningWorkerSessionIds(): string[] {
  return [];
}

/** Subscribe to cache changes (a refresh changed a state, a session appeared or ended). */
export function onWorkerSessionsChanged(listener: () => void): () => void {
  void listener;
  return () => {};
}
