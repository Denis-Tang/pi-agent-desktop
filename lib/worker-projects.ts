// Desktop side of P3 persistent cloud projects (docs/agents/cloud-workspaces.md#p3-持久云项目):
// constants and validators mirrored from worker/project.mjs (kept equal by
// lib/worker-projects.contract.test.mjs) and the reply shapes of the project RPCs.
// Client-safe: no Node or SDK imports (the Settings panel and the chat bar use it).

import { compareVersions } from "./worker-chat.ts";

export const PROJECT_SCHEMA_VERSION = 1;
export const MIN_PROJECT_WORKER_VERSION = "0.4.0";
export const MIN_PUBLISH_WORKER_VERSION = "0.5.0";
export const MIN_WORKSPACE_WORKER_VERSION = "0.6.0";

export type WorkerWorkspaceKind = "folder" | "scratch";

export function supportsWorkerWorkspaces(version: unknown): boolean {
  // Do not interpret a missing, malformed or prerelease probe as an upgrade.
  return typeof version === "string" && /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.exec(version)?.[0] === version
    && version.split(".").every(part => Number.isSafeInteger(Number(part)))
    && compareVersions(version, MIN_WORKSPACE_WORKER_VERSION) >= 0;
}

/** Mirror of worker/tasks.mjs. These are logical project identities, not GitHub repositories. */
export function workerWorkspaceKind(repo: unknown): WorkerWorkspaceKind | undefined {
  if (typeof repo !== "string") return;
  const [owner, key, extra] = repo.split("/");
  if (extra !== undefined || !validTaskId(key)) return;
  return owner === "pi-workspace" ? "folder" : owner === "pi-scratch" ? "scratch" : undefined;
}

/** Also reserve case variants so a UUID identity cannot fall through to GitHub. */
export function reservedWorkspaceRepo(repo: unknown): boolean {
  return typeof repo === "string" && workerWorkspaceKind(repo.toLowerCase()) !== undefined;
}

export function validWorkerWorkspaceStart(req: unknown): boolean {
  if (!isObject(req)) return false;
  const { repo, workspaceKind, manualBranch, base, branch } = req;
  const empty = (value: unknown) => value === undefined || value === "";
  if (workspaceKind !== undefined) {
    return (workspaceKind === "folder" || workspaceKind === "scratch") && workspaceKind === workerWorkspaceKind(repo)
      && manualBranch === undefined && empty(base) && empty(branch);
  }
  return !reservedWorkspaceRepo(repo)
    && (manualBranch === undefined || manualBranch === false || (manualBranch === true && !!projectKey(repo) && empty(branch)));
}
export const REPO_ENVIRONMENT_FILE = ".agents/environment.json";
export const MAX_SETUP_SCRIPT_BYTES = 16 * 1024;
export const SETUP_TIMEOUT_MS = 30 * 60 * 1000;
export const SETUP_LOG_TAIL_BYTES = 64 * 1024;
export const MAX_PROJECT_CHECKOUTS = 20;
export const FINISH_BLOCKERS = Object.freeze(["running", "dirty", "unpushed"] as const);
export type FinishBlocker = (typeof FINISH_BLOCKERS)[number];

const repoPattern = /^(?=[a-z0-9-]{1,39}\/)([a-z0-9]+(?:-[a-z0-9]+)*)\/(?!\.{1,2}$)([a-z0-9_.-]{1,100})$/i;

/** Mirror of worker projectKey(): the lowercase owner/name of a repository, or undefined. */
export function projectKey(repo: unknown): { owner: string; name: string } | undefined {
  if (typeof repo !== "string" || /\.git$/i.test(repo)) return undefined;
  const match = repoPattern.exec(repo);
  return match ? { owner: match[1].toLowerCase(), name: match[2].toLowerCase() } : undefined;
}

/** The same project (case-insensitive repository name). */
export function sameProject(a: unknown, b: unknown): boolean {
  const x = projectKey(a), y = projectKey(b);
  return !!x && !!y && x.owner === y.owner && x.name === y.name;
}

const utf8Bytes = (value: string) => new TextEncoder().encode(value).length;

/** Mirror of worker validSetupScript(). */
export function validSetupScript(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0")
    && utf8Bytes(value) <= MAX_SETUP_SCRIPT_BYTES;
}

// ------------------------------------------------------------- RPC replies

/** One row of `{action:'projects'}`. Sizes are bytes; null when measuring timed out. */
export interface WorkerProjectSummary {
  repo: string;
  setup: string | null;
  /** The newest session checkout's .agents/environment.json has a valid install command (null: no checkout to look at). */
  repoInstall: boolean | null;
  sizes: { environment: number | null; checkouts: number | null };
  sessions: { total: number; active: number; finished: number };
  updatedAt: string;
}

export type WorkerFinishReply =
  | { id: string; finished: true; branch?: string }
  | { id: string; blocked: FinishBlocker };

/** Setup state of a session's latest run (in the task snapshot, P3). */
export interface WorkerSetupState {
  /** stopped/interrupted setups run again before the next turn; failed ones do not. */
  state: "running" | "done" | "failed" | "stopped" | "interrupted" | "skipped";
  /** The phase that failed, stopped or ran last: the repository install command or the project script. */
  phase?: "repo" | "project";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validProjectsRequest(req: unknown) {
  return isObject(req) && req.action === "projects";
}

export function validProjectSetRequest(req: unknown) {
  return isObject(req) && req.action === "projectSet" && !!projectKey(req.repo) && !reservedWorkspaceRepo(req.repo)
    && (req.setup === null || validSetupScript(req.setup));
}

export function validClearCacheRequest(req: unknown) {
  return isObject(req) && req.action === "clearCache" && !!projectKey(req.repo) && !reservedWorkspaceRepo(req.repo);
}

export function validDeleteProjectRequest(req: unknown) {
  return isObject(req) && req.action === "deleteProject" && !!projectKey(req.repo) && !reservedWorkspaceRepo(req.repo)
    && req.confirm === req.repo;
}

function validTaskId(id: unknown) {
  return typeof id === "string" && id.length === 36 && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
}

export function validFinishRequest(req: unknown) {
  return isObject(req) && req.action === "finish" && validTaskId(req.id)
    && (req.force === undefined || req.force === true);
}

export function validSetupLogRequest(req: unknown) {
  return isObject(req) && req.action === "setupLog" && validTaskId(req.id);
}

export function validSetupState(value: unknown): value is WorkerSetupState {
  return isObject(value) && Object.keys(value).every(key => key === "state" || key === "phase")
    && typeof value.state === "string" && ["running", "done", "failed", "stopped", "interrupted", "skipped"].includes(value.state)
    && (value.phase === undefined || value.phase === "repo" || value.phase === "project");
}
