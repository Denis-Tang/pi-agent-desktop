import { workerWorkspaceKind as remoteWorkspaceKind } from "../lib/worker-projects.ts";

const STORAGE_KEY = "pi-web:cloud-project-choices-v1";
const CACHE_TTL = 60_000;
const MAX_CACHE_PAGES = 100;

interface RecentProject { serverId: string; repo: string; branch: string }
interface ProjectChoices { recent: RecentProject[]; bindings: [string, string][] }
export interface GithubPage { rows: string[]; defaultBranch?: string; hasMore: boolean }
export const newScratchRepo = () => `pi-scratch/${crypto.randomUUID()}`;
const text = (value: unknown): value is string => typeof value === "string" && Boolean(value.trim());
const isPair = (value: unknown): value is [string, string] => Array.isArray(value) && value.length === 2
  && text(value[0]) && text(value[1]) && !remoteWorkspaceKind(value[1]);
const isRecent = (value: unknown): value is [string, string, string] => Array.isArray(value) && value.length === 3
  && text(value[0]) && text(value[1]) && remoteWorkspaceKind(value[1]) !== "scratch"
  && (value[2] === "" || text(value[2]));

export function readCloudProjectChoices(): ProjectChoices {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as { recent?: unknown; bindings?: unknown } | null;
    return {
      // Older global recents have no device identity; don't attribute them to any device.
      recent: Array.isArray(data?.recent) ? data.recent.filter(isRecent)
        .map(([serverId, repo, branch]) => ({ serverId, repo, branch })) : [],
      bindings: Array.isArray(data?.bindings) ? data.bindings.filter(isPair) : [],
    };
  } catch {
    return { recent: [], bindings: [] };
  }
}

function saveCloudProjectChoices({ recent, bindings }: ProjectChoices) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ recent: recent.map(({ serverId, repo, branch }) => [serverId, repo, branch]), bindings })); }
  catch { /* The current selection still works with storage disabled. */ }
}

export function localProjectKey(path: string) {
  const key = path.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return /^[a-z]:\/|^\/\//i.test(key) ? key.toLowerCase() : key;
}

export function rememberRemoteProject(serverId: string, repo: string, branch: string) {
  if (!repo.trim() || remoteWorkspaceKind(repo) === "scratch") return;
  const choices = readCloudProjectChoices();
  const device = choices.recent.filter((item) => item.serverId === serverId && item.repo.toLowerCase() !== repo.toLowerCase());
  choices.recent = [{ serverId, repo, branch }, ...device.slice(0, 11), ...choices.recent.filter((item) => item.serverId !== serverId)];
  saveCloudProjectChoices(choices);
}

export function bindRemoteProject(projectKey: string, repo: string | null) {
  const choices = readCloudProjectChoices();
  choices.bindings = choices.bindings.filter(([key]) => key !== projectKey);
  if (repo && !remoteWorkspaceKind(repo)) choices.bindings.push([projectKey, repo]);
  saveCloudProjectChoices(choices);
  return choices;
}

export async function getCloudJSON(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(path, {
    method: "GET", headers: { "X-Pi-Cloud": "status" }, cache: "no-store",
    // Let the controller's 50 s probe finish unless the menu closes first.
    signal: AbortSignal.any([signal, AbortSignal.timeout(55_000)]),
  });
  // 503 means there is no current status, not that the server is confirmed offline.
  return response.ok ? await response.json() : null;
}

function githubPath(repo: string | null, query: string, page: number) {
  const params = new URLSearchParams();
  if (repo) params.set("repo", repo);
  if (query) params.set("q", query);
  if (query || page > 1) params.set("page", String(page));
  return `/api/cloud/${repo ? "branches" : "repos"}?${params}`;
}

const cache = new Map<string, { result: GithubPage; expires: number }>();

export function cachedGithubPage(repo: string | null, query: string, page: number) {
  if (remoteWorkspaceKind(repo ?? query)) return undefined;
  const entry = cache.get(githubPath(repo, query, page));
  return entry && entry.expires > Date.now() ? entry.result : undefined;
}

export async function getGithubPage(repo: string | null, query: string, page: number, signal: AbortSignal): Promise<GithubPage | null> {
  if ((!repo && !query) || remoteWorkspaceKind(repo ?? query)) return null;
  const cached = cachedGithubPage(repo, query, page);
  if (cached) return cached;
  const path = githubPath(repo, query, page);
  const data = await getCloudJSON(path, signal) as { repos?: unknown; branches?: unknown; defaultBranch?: unknown; hasMore?: unknown } | null;
  signal.throwIfAborted();
  const rows = repo ? data?.branches : data?.repos;
  if (!Array.isArray(rows) || !rows.every((row) => typeof row === "string" && row.trim())) return null;
  const defaultBranch = typeof data?.defaultBranch === "string" && data.defaultBranch.trim() ? data.defaultBranch : undefined;
  const result = { rows: [...new Set<string>(rows)].filter((row) => repo || !remoteWorkspaceKind(row)),
    defaultBranch, hasMore: data?.hasMore === true };
  if (cache.size >= MAX_CACHE_PAGES) cache.delete(cache.keys().next().value!);
  cache.set(path, { result, expires: Date.now() + CACHE_TTL });
  return result;
}
