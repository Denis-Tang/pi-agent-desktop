// Server-only local layout of a Worker session (P2, docs/agents/cloud-workspaces.md).
import { join } from "node:path";
import { cloudRoot, isUuid, sessionDir } from "./cloud-delivery.ts";

// <AgentDir>/pi-web/cloud/<serverId>/sessions/<taskId>/
//   task.json          cached summary (P1, extended by P2 with title/updatedAt/lastRunKey)
//   session.jsonl      byte mirror of the server's tasks/<taskId>/session.jsonl
//   mirror.json        { size, sha256 } of the mirrored bytes, written after each append
// <AgentDir>/pi-web/cloud/<serverId>/repos/<owner>/<repo>/
//   empty directory, the display cwd that groups a repo's sessions in the sidebar.

export function workerSessionMirrorPath(serverId: string, taskId: string): string {
  return join(sessionDir(serverId, taskId), "session.jsonl");
}

export function workerMirrorStatePath(serverId: string, taskId: string): string {
  return join(sessionDir(serverId, taskId), "mirror.json");
}

// Same grammar as worker/tasks.mjs `repoName` (plus its `.git` refusal).
const repoName = /^(?=[a-z0-9-]{1,39}\/)([a-z0-9]+(?:-[a-z0-9]+)*)\/(?!\.{1,2}$)([a-z0-9_.-]{1,100})$/i;

/** The sidebar project of a Worker session: one per server and repository. */
export function workerProjectCwd(serverId: string, repo: string): string {
  const match = repoName.exec(repo);
  if (!isUuid(serverId) || !match || /\.git$/i.test(match[2])) {
    throw new Error("Invalid worker project");
  }
  return join(cloudRoot(), serverId, "repos", match[1], match[2]);
}

