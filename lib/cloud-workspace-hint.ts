import { isWorkerProjectCwdHint } from "./worker-chat";

// Presentation only. Server authorization always resolves the reserved path
// against the actual SDK agent directory, never against this suffix alone.
export function isCloudWorkspaceHint(cwd?: string | null) {
  return !!cwd && /[\\/]cloud-workspaces[\\/][a-f0-9]{16}[\\/]?$/i.test(cwd);
}

/** Both remote backends keep bookkeeping directories off local project surfaces. */
export function isCloudProjectHint(cwd?: string | null) {
  return isCloudWorkspaceHint(cwd) || isWorkerProjectCwdHint(cwd);
}
