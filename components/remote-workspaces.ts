import { useSyncExternalStore } from "react";
import { projectDisplayName } from "@/lib/session-ui-state-shared";

export type RemoteWorkspace = { serverId: string; name: string; repo: string };

const storageKey = "pi-web:remote-workspaces-v1";
const requestEvent = "pi:request-remote-workspace";
const empty: RemoteWorkspace[] = [];
const listeners = new Set<() => void>();
let rawSnapshot: string | null = null;
let snapshot = empty;
let storageUnavailable = false;

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const scratchRepo = new RegExp(`^pi-scratch/${uuid}$`, "i");
const workspaceRepo = new RegExp(`^pi-workspace/${uuid}$`, "i");
const githubRepo = /^(?=[^/]{1,39}\/)[a-z0-9]+(?:-[a-z0-9]+)*\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i;

export const isScratchRepo = (repo: string) => scratchRepo.test(repo);
export const isWorkspaceRepo = (repo: string) => workspaceRepo.test(repo);
export const isGithubWorkspaceRepo = (repo: string) => githubRepo.test(repo) && !/\.git$/i.test(repo)
  && !isScratchRepo(repo) && !isWorkspaceRepo(repo);

/** Tree/order key only, never a cwd. GitHub repo identifiers are case insensitive. */
export const remoteWorkspaceKey = ({ serverId, repo }: Pick<RemoteWorkspace, "serverId" | "repo">) =>
  `remote-workspace:${encodeURIComponent(serverId)}/${repo.toLowerCase()}`;

function validWorkspace(entry: unknown): entry is RemoteWorkspace {
  if (typeof entry !== "object" || !entry) return false;
  const { serverId, name, repo } = entry as Partial<RemoteWorkspace>;
  return typeof serverId === "string" && /^[a-z0-9._-]+$/i.test(serverId)
    && typeof name === "string" && typeof projectDisplayName(name) === "string"
    && typeof repo === "string" && (isWorkspaceRepo(repo) || isGithubWorkspaceRepo(repo));
}

function readWorkspaces(): RemoteWorkspace[] {
  if (typeof window === "undefined") return empty;
  let raw: string | null;
  try { raw = window.localStorage.getItem(storageKey); }
  catch { return snapshot; }
  if (storageUnavailable || raw === rawSnapshot) return snapshot;
  rawSnapshot = raw;
  try {
    const rows: unknown = JSON.parse(raw ?? "null");
    snapshot = Array.isArray(rows) ? [...new Map(rows.filter(validWorkspace)
      .map((w) => [remoteWorkspaceKey(w), w])).values()] : empty;
  } catch { snapshot = empty; }
  return snapshot;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === storageKey || event.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useRemoteWorkspaces(): RemoteWorkspace[] {
  return useSyncExternalStore(subscribe, readWorkspaces, () => empty);
}

export function saveRemoteWorkspace(w: RemoteWorkspace): void {
  if (typeof window === "undefined" || !validWorkspace(w)) return;
  const { serverId, repo } = w;
  const name = w.name.trim();
  const before = readWorkspaces();
  const key = remoteWorkspaceKey(w);
  // Opening a previously named repo from another picker reuses its project.
  if (before.some((item) => remoteWorkspaceKey(item) === key)) return;
  snapshot = [{ serverId, name, repo }, ...before];
  rawSnapshot = JSON.stringify(snapshot);
  try {
    window.localStorage.setItem(storageKey, rawSnapshot);
    storageUnavailable = false;
  } catch { storageUnavailable = true; }
  for (const listener of listeners) listener();
}

export function requestRemoteWorkspace(serverId: string): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(requestEvent, { detail: serverId }));
}

export function onRemoteWorkspaceRequest(open: (serverId: string) => void): () => void {
  const onRequest = (event: Event) => {
    const serverId: unknown = (event as CustomEvent<unknown>).detail;
    if (typeof serverId === "string") open(serverId);
  };
  window.addEventListener(requestEvent, onRequest);
  return () => window.removeEventListener(requestEvent, onRequest);
}
