"use client";

import { useSyncExternalStore } from "react";
import { APP_PREF_KEYS, getPrefJson, setPrefJson } from "./app-prefs";
import { normalizeProjectKey } from "./project-order";
import type { SidebarProjectsState } from "./sidebar-projects-store";

const ENDPOINT = "/api/sidebar-projects";
const EMPTY: SidebarProjectsState = { version: 1, projects: [], order: [] };
const listeners = new Set<() => void>();
type Update = (state: SidebarProjectsState) => SidebarProjectsState;
const pending = new Set<Update>();
let confirmed: SidebarProjectsState | undefined;
let snapshot: SidebarProjectsState | undefined;
let queue: Promise<unknown> = Promise.resolve();
let refreshing: Promise<void> | undefined;

function getConfirmed(): SidebarProjectsState {
  if (!confirmed) {
    const stored = getPrefJson<SidebarProjectsState>(APP_PREF_KEYS.sidebarProjects);
    confirmed = stored?.version === 1 && Array.isArray(stored.projects) && Array.isArray(stored.order)
      && stored.projects.every((entry) => entry && typeof entry.key === "string" && typeof entry.root === "string" && typeof entry.createdAt === "string")
      && stored.order.every((key) => typeof key === "string") ? stored : EMPTY;
  }
  return confirmed;
}

function publish(): void {
  const state = getConfirmed();
  // Mirror only confirmed state so reloads never resurrect a failed optimistic add.
  setPrefJson(APP_PREF_KEYS.sidebarProjects, state);
  snapshot = [...pending].reduce((current, update) => update(current), state);
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useSidebarProjects(): SidebarProjectsState {
  return useSyncExternalStore(subscribe, () => snapshot ?? getConfirmed(), () => EMPTY);
}

function enqueue<T>(request: () => Promise<T>): Promise<T> {
  const result = queue.then(request);
  queue = result.catch(() => undefined);
  return result;
}

export function refreshSidebarProjects(): Promise<void> {
  refreshing ??= enqueue(async () => {
    try {
      const response = await fetch(ENDPOINT, { cache: "no-store" });
      if (!response.ok) return;
      const state = await response.json() as Omit<SidebarProjectsState, "version">;
      confirmed = { version: 1, ...state };
      publish();
    } catch {
      // Keep the cached view through a transient connection failure.
    } finally {
      refreshing = undefined;
    }
  });
  return refreshing;
}

type MutationResult = {
  state?: SidebarProjectsState;
  cwd?: string;
  projectRoot?: string;
  projectKey?: string;
  removed?: boolean;
  hasSessions?: boolean;
  error?: string;
};

function mutate(body: Record<string, unknown>, update?: Update): Promise<MutationResult> {
  if (update) {
    pending.add(update);
    publish();
  }
  return enqueue(async () => {
    try {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json() as MutationResult;
      if (response.status === 409 && result.hasSessions) return result;
      if (!response.ok) return { error: result.error ?? `HTTP ${response.status}` };
      if (!result.state) return { error: "Project state is missing" };
      confirmed = result.state;
      return result;
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (update) pending.delete(update);
      publish();
    }
  });
}

function optimisticRegistration(root: string, createdAt = new Date().toISOString()): Update {
  const key = normalizeProjectKey(root);
  return (state) => {
    const existing = state.projects.find((project) => normalizeProjectKey(project.root) === key);
    const project = { key, root, createdAt: existing && existing.createdAt < createdAt ? existing.createdAt : createdAt };
    return { ...state, projects: existing
      ? state.projects.map((entry) => entry === existing ? project : entry)
      : [...state.projects, project] };
  };
}

export function addSidebarProject(cwd: string, optimisticProjectRoot?: string): Promise<MutationResult> {
  return mutate({ action: "add", cwd }, optimisticRegistration(optimisticProjectRoot ?? cwd));
}

export function retainSidebarProject(projectRoot: string, createdAt?: string): Promise<MutationResult> {
  return mutate({ action: "retain", projectRoot, createdAt }, optimisticRegistration(projectRoot, createdAt));
}

export function removeSidebarProject(projectRoot: string): Promise<MutationResult> {
  return mutate({ action: "remove", projectRoot });
}

export function saveSidebarProjectOrder(order: readonly string[]): Promise<MutationResult> {
  return mutate({ action: "reorder", order }, (state) => ({ ...state, order: [...order] }));
}
