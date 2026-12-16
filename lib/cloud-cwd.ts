import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { cloudTaskForCwd } from "./cloud-task";

function realpathOrSelf(absolute: string): string {
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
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
    return cloudCwdIdentity(cwd) !== undefined;
  } catch {
    return true;
  }
}
