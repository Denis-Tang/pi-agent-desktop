import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { cloudRoot } from "./cloud-delivery";
import { samePath } from "./paths";

// Preserve the old namespace without loading the Debian controller or SSH.
function workspacePathKey(path: string) {
  return process.platform === "win32" ? path.replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i, "\\\\")
    .replace(/^[\\/]{2}[?.][\\/]/, "") : path;
}

export function cloudTaskForCwd(cwd: string): string | undefined {
  const windows = process.platform === "win32";
  const root = workspacePathKey(resolve(getAgentDir(), "cloud-workspaces"));
  const path = workspacePathKey(cwd);
  const anchor = parse(path).root;
  const parts = path.slice(anchor.length).split(windows ? /[\\/]+/ : /\/+/).filter(Boolean);
  let prefix = resolve(anchor || ".");
  for (let i = 0; i <= parts.length; i++) {
    if (samePath(prefix, root)) {
      const task = windows ? parts[i]?.toLowerCase() : parts[i];
      if (!isAbsolute(path) || i !== parts.length - 1 || !task || !/^[a-f0-9]{16}$/.test(task)) {
        throw new Error("Invalid reserved cloud workspace path");
      }
      return task;
    }
    if (i < parts.length) {
      const part = parts[i];
      // NTFS streams and trailing dots or spaces must not bypass the reservation.
      prefix = resolve(prefix, windows && part !== ".."
        ? part.split(":", 1)[0].replace(/[ .]+$/, "") : part);
    }
  }
  return undefined;
}

function realpathOrSelf(absolute: string): string {
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

// A new session file may not exist yet. Resolve the nearest existing parent
// too, so a junction cannot turn a future local write into a mirror write.
function realTarget(path: string): string {
  let parent = path;
  const tail: string[] = [];
  for (;;) {
    try { return resolve(realpathSync.native(parent), ...tail); }
    catch {
      const next = dirname(parent);
      if (next === parent) return resolve(path);
      tail.unshift(basename(parent));
      parent = next;
    }
  }
}

export function isWorkerCloudPath(path?: string | null): boolean {
  if (!path) return false;
  const root = cloudRoot();
  const inside = (base: string, target: string) => {
    const suffix = relative(base, target);
    return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
  };
  return inside(root, path) || inside(realTarget(root), realTarget(path));
}

function taskForRealCwd(cwd: string, task = cloudTaskForCwd(cwd)): string | undefined {
  if (task !== undefined) return task;
  // The SDK profile itself can be reached through a directory link (including
  // a linked home directory). Match against the same reservation in that case.
  const agentDir = resolve(getAgentDir());
  const realAgentDir = realpathOrSelf(agentDir);
  if (realAgentDir === agentDir) return undefined;
  const suffix = relative(realAgentDir, cwd);
  if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith(`..${sep}`)) return undefined;
  return cloudTaskForCwd(resolve(agentDir, suffix));
}

export function cloudCwdIdentity(cwd: string): { task: string; cwd: string } | undefined {
  // Check before normalizing away traversal or platform-specific spellings.
  const requestedTask = cloudTaskForCwd(cwd);
  const absolute = resolve(cwd);
  const lexicalTask = requestedTask ?? (absolute === cwd ? undefined : cloudTaskForCwd(absolute));
  const real = realpathOrSelf(absolute);
  // A path resolving into the reservation and a reserved path resolving out of
  // it are both cloud-only. Neither may fall through to the local loadout.
  const realTask = taskForRealCwd(real, absolute === real ? lexicalTask : undefined);
  if (realTask !== undefined && lexicalTask !== undefined && realTask !== lexicalTask) {
    throw new Error("Cloud task cwd has conflicting bindings");
  }
  if (realTask !== undefined) return { task: realTask, cwd: real };
  if (lexicalTask !== undefined) return { task: lexicalTask, cwd: absolute };

  // On POSIX the filesystem follows links before applying `..`, unlike
  // path.resolve() and Node's non-native realpathSync(). A route using the
  // raw cwd must not treat that second spelling as local either.
  if (process.platform !== "win32" && cwd.split("/").includes("..")) {
    let native: string;
    try { native = realpathSync.native(cwd); }
    catch { return undefined; }
    if (native !== real && taskForRealCwd(native) !== undefined) {
      throw new Error("Invalid reserved cloud workspace path");
    }
  }
  return undefined;
}

/** Local-only entry points must also refuse malformed or conflicting reservations. */
export function isCloudCwd(cwd?: string | null): boolean {
  if (!cwd) return false;
  try {
    return isWorkerCloudPath(cwd) || cloudCwdIdentity(cwd) !== undefined;
  } catch {
    return true;
  }
}
