import { isLocalRequest } from "./remote-access";
import { parseWorkerSessionId } from "./worker-chat";

// A stale URL or saved tab from a pre-split installation must never dispatch
// remote work or turn a Worker mirror into a writable local AgentSession.
export function workerConflict(req: Request) {
  if (!isLocalRequest(req)) return Response.json({ error: "Local desktop required" }, { status: 403 });
  return Response.json({ error: "Remote sessions require Pi Agent Beta", code: "worker_session" }, { status: 409 });
}

export function rejectWorker(req: Request, id: unknown) {
  if (parseWorkerSessionId(id)) return workerConflict(req);
}
