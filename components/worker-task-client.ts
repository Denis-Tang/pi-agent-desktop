// Wire contract for the independent SSH Worker, not the Debian session API.
import {
  FINISH_BLOCKERS, SETUP_LOG_TAIL_BYTES, projectKey, reservedWorkspaceRepo, supportsWorkerWorkspaces, validSetupScript, validSetupState, workerWorkspaceKind,
  type WorkerFinishReply, type WorkerProjectSummary, type WorkerSetupState, type WorkerWorkspaceKind,
} from "../lib/worker-projects";

const taskStates = ["starting", "running", "completed", "failed", "stopped"] as const;
export type WorkerTask = {
  id: string; repo: string; base: string; branch: string; state: (typeof taskStates)[number];
  output: string; error?: string; model: string; finished?: boolean; setup?: WorkerSetupState;
  manualBranch?: true; currentBranch?: string | null;
};
export type WorkerProbe = { installed: boolean; version?: string; github: boolean; authorized: boolean; models: string[] };
export type WorkerReview = { diff: string; head: string; reviewId: string; currentBranch?: string | null };
export type WorkerPR = { number: number; url: string; head: string; state: string };
export type WorkerStart = {
  repo: string; base: string; branch?: string; prompt: string; model: string;
  workspaceKind?: WorkerWorkspaceKind;
  manualBranch?: true;
  images?: { type: "image"; data: string; mimeType: string }[];
};

/** Return null when sending would pass a non-GitHub workspace to an older Worker. */
export function workerStartMode(repo: string, version?: string): Pick<WorkerStart, "workspaceKind" | "manualBranch"> | null {
  const kind = workerWorkspaceKind(repo);
  if (!kind && (!projectKey(repo) || reservedWorkspaceRepo(repo))) return null;
  if (!supportsWorkerWorkspaces(version)) return kind ? null : {};
  return kind ? { workspaceKind: kind } : { manualBranch: true };
}

export function workerPRBranch(task: WorkerTask, review?: WorkerReview) {
  // A review is more recent than status and binds the branch on the Worker.
  const current = review?.currentBranch !== undefined ? review.currentBranch : task.currentBranch;
  const manual = task.manualBranch === true || current !== undefined;
  return { manual, working: manual && !task.finished ? current : task.branch || task.base,
    needsPRBranch: !manual && task.branch === "main",
    manualTopic: !!current && !["main", task.base.toLowerCase()].includes(current.toLowerCase()) };
}

type Actions = {
  projects: [Record<string, never>, { projects: WorkerProjectSummary[] }];
  projectSet: [{ repo: string; setup: string | null }, { ok: true }];
  clearCache: [{ repo: string }, { ok: true }];
  deleteProject: [{ repo: string; confirm: string }, { ok: true }];
  finish: [{ id: string; force?: true }, WorkerFinishReply];
  setupLog: [{ id: string }, { log: string }];
  probe: [Record<string, never>, WorkerProbe];
  list: [Record<string, never>, { tasks: WorkerTask[] }];
  start: [WorkerStart & { id: string }, WorkerTask];
  status: [{ id: string }, WorkerTask];
  stop: [{ id: string }, WorkerTask];
  send: [{ id: string; prompt: string; requestId: string }, WorkerTask];
  diff: [{ id: string }, WorkerReview];
  pr: [{ id: string; title: string; body?: string; branch?: string; expectedHead: string; reviewId: string }, WorkerPR];
  prStatus: [{ id: string }, WorkerPR | { state: "none" }];
  merge: [{ id: string; number: number; expectedHead: string }, WorkerPR];
};

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
export const isWorkerModel = (value: unknown): value is string => typeof value === "string" && /^[^/\s]+\/[^\s]+$/.test(value);
export const workerTaskActive = (task: WorkerTask) => task.state === "starting" || task.state === "running";
const isTask = (data: unknown): data is WorkerTask => record(data) && text(data.id) && text(data.repo) && text(data.base)
  && typeof data.branch === "string" && taskStates.some((state) => state === data.state)
  && (data.finished === undefined || typeof data.finished === "boolean")
  && (data.setup === undefined || validSetupState(data.setup))
  && (data.manualBranch === undefined || data.manualBranch === true)
  && (data.currentBranch === undefined || data.currentBranch === null || text(data.currentBranch))
  && typeof data.output === "string" && (data.error === undefined || typeof data.error === "string") && isWorkerModel(data.model);
const isPR = (data: Record<string, unknown>) => Number.isSafeInteger(data.number) && Number(data.number) > 0
  && text(data.url) && text(data.head) && text(data.state) && data.state !== "none";

const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const size = (value: unknown) => value === null || count(value);
function isProject(data: unknown) {
  return record(data) && !!projectKey(data.repo) && (data.setup === null || validSetupScript(data.setup))
    && (data.repoInstall === null || typeof data.repoInstall === "boolean")
    && record(data.sizes) && size(data.sizes.environment) && size(data.sizes.checkouts)
    && record(data.sessions) && count(data.sessions.total) && count(data.sessions.active) && count(data.sessions.finished)
    && text(data.updatedAt) && Number.isFinite(Date.parse(data.updatedAt));
}

function validResult(action: keyof Actions, data: unknown, fields: Actions[keyof Actions][0]) {
  if (!record(data)) return false;
  switch (action) {
    case "projects": return Array.isArray(data.projects) && data.projects.every(isProject);
    case "projectSet":
    case "clearCache":
    case "deleteProject": return data.ok === true;
    case "finish": return "id" in fields && data.id === fields.id && (data.finished === true
      ? data.blocked === undefined && (data.branch === undefined || text(data.branch))
      : data.finished === undefined && FINISH_BLOCKERS.some(reason => reason === data.blocked));
    case "setupLog": return typeof data.log === "string" && new TextEncoder().encode(data.log).length <= SETUP_LOG_TAIL_BYTES;
    case "probe": return typeof data.installed === "boolean" && (data.version === undefined || text(data.version))
      && typeof data.github === "boolean" && typeof data.authorized === "boolean"
      && Array.isArray(data.models) && data.models.every((model) => typeof model === "string");
    case "list": return Array.isArray(data.tasks) && data.tasks.every(isTask);
    case "diff": return typeof data.diff === "string" && text(data.head) && text(data.reviewId)
      && (data.currentBranch === undefined || data.currentBranch === null || text(data.currentBranch));
    case "prStatus": return data.state === "none" || isPR(data);
    case "pr": return isPR(data);
    case "merge": return isPR(data) && "number" in fields && data.number === fields.number;
    default: return "id" in fields && isTask(data) && data.id === fields.id;
  }
}

const deliveries = "/api/cloud/deliveries";
const cloudHeaders = { "x-pi-cloud": "status" };

export function rememberWorkerTasks(serverId: string, tasks: WorkerTask[]) {
  if (!tasks.length) return;
  const summaries = tasks.map(({ id, repo, base, branch, model, state, finished, setup }) => ({ id, repo, base, branch, model, state, finished, setup }));
  // A local cache failure must not turn a successful remote mutation into a retry.
  return fetch(deliveries, { method: "POST", headers: { ...cloudHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "remember", serverId, tasks: summaries }) }).catch(() => {});
}

export async function cachedWorkerTasks(serverId: string, signal: AbortSignal): Promise<WorkerTask[]> {
  const response = await fetch(`${deliveries}?${new URLSearchParams({ serverId })}`, { headers: cloudHeaders, cache: "no-store", signal });
  if (!response.ok) return [];
  const data = await response.json();
  return Array.isArray(data?.tasks) ? data.tasks.map((task: unknown) => record(task) && { ...task, output: "" }).filter(isTask) : [];
}

export type SshIssue = "host-key" | "missing-alias" | "usb-setup" | "usb-device" | "usb-host-key-alias";
const sshIssues = new Set<SshIssue>(["host-key", "missing-alias", "usb-setup", "usb-device", "usb-host-key-alias"]);

export class WorkerResponseError extends Error {
  constructor(message: string, readonly transport?: keyof Actions, readonly sshIssue?: SshIssue) { super(message); }
}

export async function requestWorker<A extends keyof Actions>(serverId: string, action: A, fields: Actions[A][0], signal: AbortSignal): Promise<Actions[A][1]> {
  const transportFailed = (): never => {
    // Leaving the panel cancels the caller's signal. Only a timeout or lost connection is a failure.
    signal.throwIfAborted();
    throw new WorkerResponseError("", action);
  };
  const response = await fetch("/api/cloud/worker", {
    method: "POST", cache: "no-store", headers: { "x-pi-cloud": "status", "Content-Type": "application/json" },
    body: JSON.stringify({ serverId, action, ...fields }), signal: AbortSignal.any([signal, AbortSignal.timeout(65_000)]),
  }).catch(transportFailed);
  const data: unknown = await response.json().catch(error => error instanceof SyntaxError ? null : transportFailed());
  signal.throwIfAborted();
  if (!response.ok || !validResult(action, data, fields)) {
    const message = !response.ok && record(data) && text(data.error) ? data.error : "";
    // Host-key and USB issues are actionable transport diagnostics, not generic offline errors.
    const sshIssue = !response.ok && record(data) && typeof data.sshIssue === "string" && sshIssues.has(data.sshIssue as SshIssue)
      ? data.sshIssue as SshIssue : undefined;
    throw new WorkerResponseError(message, response.status === 502 || response.status === 503 ? action : undefined, sshIssue);
  }
  return data as Actions[A][1];
}

export function workerErrorDetail(error: unknown) {
  if (error instanceof WorkerResponseError && error.transport) return { transport: error.transport, sshIssue: error.sshIssue };
  return { message: error instanceof WorkerResponseError ? error.message : "" };
}
export type WorkerError = ReturnType<typeof workerErrorDetail>;

// Only explicit standalone commands may dispatch a merge. A recognizable merge
// instruction with extra arguments or in a larger prompt is never sent to Pi.
export function workerMergeIntent(prompt: string): { number?: number } | "blocked" | null {
  const value = prompt.trim();
  if (value === "/merge" || /^(?:帮我|幫我)?合[并併]\s*PR$/i.test(value)) return {};
  const number = /^合并 PR #([1-9]\d*)$/.exec(value)?.[1] ?? /^合併 PR #([1-9]\d*)$/.exec(value)?.[1];
  if (number && Number.isSafeInteger(Number(number))) return { number: Number(number) };
  const normalized = value.normalize("NFKC");
  if (/(?:^|[\s`'"(])\/merge\b|\bgh\s+pr\s+merge\b/i.test(normalized)
    || (/(?:\bmerg(?:e|ing)\b|\bsquash\b|合[并併])/i.test(normalized)
      && /(?:\bPRs?\b|\bpull[ -]requests?\b|拉取請求|拉取请求|\/pull\/\d+|#\s*\d+)/i.test(normalized))) return "blocked";
  return null;
}

export function sameOpenWorkerPR(current: WorkerPR | null, latest: WorkerPR | null) {
  return current !== null && latest !== null && current.state.toLowerCase() === "open" && latest.state.toLowerCase() === "open"
    && current.number === latest.number && current.head === latest.head;
}

export function workerPRUrl(value: string) {
  try {
    const url = new URL(value);
    return url.origin === "https://github.com" && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}
