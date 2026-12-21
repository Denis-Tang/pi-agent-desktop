import { isCloudProjectHint } from "@/lib/cloud-workspace-hint";
import type { SessionInfo } from "@/lib/types";
import { parseWorkerSessionId } from "@/lib/worker-chat";

export function isRemoteProjectRoot(root?: string | null): boolean {
  return typeof root === "string" && (isCloudProjectHint(root) || root.startsWith("remote-workspace:"));
}

export function isLocalWorkspaceSelection(sessionId?: string | null, cwd?: string | null): boolean {
  return !parseWorkerSessionId(sessionId) && !isRemoteProjectRoot(cwd);
}

// Stable shows only local sessions. This is a view filter, not a change to persisted history.
export function isLocalSession(session: SessionInfo): boolean {
  return session.source !== "worker" && !session.worker && isLocalWorkspaceSelection(session.id, session.cwd)
    && !isRemoteProjectRoot(session.projectRoot);
}
