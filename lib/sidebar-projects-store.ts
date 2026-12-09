import { mkdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { invalidateAllowedRootsCache } from "./allowed-roots";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { projectIdentityKey } from "./project-identity";

export interface RegisteredProject {
  key: string;
  root: string;
  createdAt: string;
}

export interface SidebarProjectsState {
  version: 1;
  projects: RegisteredProject[];
  order: string[];
}

export function getSidebarProjectsPath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web", "sidebar-projects.json");
}

function isoTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return;
  const day = value.slice(0, 10);
  if (new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day) return date.toISOString();
}

export function readSidebarProjectsState(filePath = getSidebarProjectsPath()): SidebarProjectsState {
  try {
    const state = JSON.parse(readFileSync(filePath, "utf8")) as SidebarProjectsState;
    if (state?.version === 1 && Array.isArray(state.projects) && Array.isArray(state.order)
      && state.projects.every((entry) => entry && typeof entry.root === "string" && isAbsolute(entry.root)
        && entry.key === projectIdentityKey(entry.root) && typeof entry.createdAt === "string"
        && isoTimestamp(entry.createdAt) === entry.createdAt)
      && state.order.every((key) => typeof key === "string" && key.length > 0)) return state;
  } catch {
    // A missing or unreadable registry contributes no projects or allowed roots.
  }
  return { version: 1, projects: [], order: [] };
}

export function readRegisteredProjectRoots(filePath?: string): string[] {
  return readSidebarProjectsState(filePath).projects.map(({ root }) => root);
}

function writeState(filePath: string, state: SidebarProjectsState): SidebarProjectsState {
  mkdirSync(dirname(filePath), { recursive: true });
  writePrivateFileAtomicSync(filePath, JSON.stringify(state, null, 2));
  return state;
}

export function registerSidebarProject(
  entry: { root: string; createdAt?: string },
  filePath = getSidebarProjectsPath(),
): SidebarProjectsState {
  const state = readSidebarProjectsState(filePath);
  const key = projectIdentityKey(entry.root);
  const createdAt = isoTimestamp(entry.createdAt);
  const existing = state.projects.find((project) => project.key === key);
  if (existing) {
    existing.root = entry.root;
    if (createdAt && createdAt < existing.createdAt) existing.createdAt = createdAt;
  } else {
    state.projects.push({ key, root: entry.root, createdAt: createdAt ?? new Date().toISOString() });
  }
  writeState(filePath, state);
  invalidateAllowedRootsCache();
  return state;
}

export function removeSidebarProjectEntry(projectRoot: string, filePath = getSidebarProjectsPath()): SidebarProjectsState {
  const state = readSidebarProjectsState(filePath);
  const key = projectIdentityKey(projectRoot);
  state.projects = state.projects.filter((entry) => entry.key !== key);
  state.order = state.order.filter((orderedKey) => orderedKey !== key);
  writeState(filePath, state);
  invalidateAllowedRootsCache();
  return state;
}

export function writeSidebarProjectOrder(order: readonly string[], filePath = getSidebarProjectsPath()): SidebarProjectsState {
  const state = readSidebarProjectsState(filePath);
  state.order = [...new Set(order.filter((key) => typeof key === "string" && key.trim()))];
  return writeState(filePath, state);
}

export function pruneMissingEmptyProjects(
  activeSessionKeys: ReadonlySet<string>,
  filePath = getSidebarProjectsPath(),
  fsOps: { statSync(path: string): Pick<Stats, "isDirectory"> } = { statSync },
): SidebarProjectsState {
  const state = readSidebarProjectsState(filePath);
  const missing = new Set<string>();
  for (const { key, root } of state.projects) {
    if (activeSessionKeys.has(key)) continue;
    try {
      fsOps.statSync(root);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") continue;
      try {
        if (fsOps.statSync(dirname(root)).isDirectory()) missing.add(key);
      } catch {
        // Keep projects on temporarily unavailable volumes or paths.
      }
    }
  }
  if (missing.size > 0) {
    state.projects = state.projects.filter(({ key }) => !missing.has(key));
    state.order = state.order.filter((key) => !missing.has(key));
    writeState(filePath, state);
    invalidateAllowedRootsCache();
  }
  return state;
}
