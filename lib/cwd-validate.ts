import { readdirSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { allowFileRoot } from "./allowed-roots";
import { ensureChatCwd, ensureChatWorkspace, isChatRootPath, isChatWorkspacePath } from "./chat-workspace";
import { directoryPermissionMessage, isPermissionError } from "./directory-browser";
import { resolveExistingPath } from "./paths";
import { projectIdentityKey } from "./project-identity";
import { userHome } from "./user-home";
import { resolveProject } from "./worktree";

function normalizeCwd(cwd: string): string {
  if (cwd === "~") return userHome();
  if (cwd.startsWith("~/") || (process.platform === "win32" && cwd.startsWith("~\\"))) {
    return resolve(userHome(), cwd.slice(2));
  }
  return isAbsolute(cwd) ? cwd : resolve(cwd);
}

function probeDirectory(path: string, label: string) {
  try {
    if (!statSync(path).isDirectory()) {
      return { error: `Path is not a directory: ${label}`, status: 400 };
    }
  } catch (error) {
    return isPermissionError(error)
      ? { error: directoryPermissionMessage(label), status: 403 }
      : { error: `Directory does not exist: ${label}`, status: 400 };
  }
  // Listing the directory also exercises macOS TCC, which mode checks miss.
  try {
    readdirSync(path);
  } catch (error) {
    return isPermissionError(error)
      ? { error: directoryPermissionMessage(label), status: 403 }
      : { error: `Directory cannot be read: ${label}`, status: 400 };
  }
}

export async function validateCwd(value: unknown, { allowChat = true } = {}) {
  const cwd = typeof value === "string" ? value.trim() : "";
  if (!cwd) return { error: "Path is required", status: 400 } as const;

  const normalizedCwd = normalizeCwd(cwd);
  if (isChatWorkspacePath(normalizedCwd)) {
    if (!allowChat) return { error: "Chat workspace cannot be added as a project", status: 400 } as const;
    const chatRoot = await ensureChatWorkspace();
    const chatCwd = isChatRootPath(normalizedCwd) ? chatRoot : normalizedCwd;
    await ensureChatCwd(chatCwd);
    allowFileRoot(chatCwd);
    return { success: true, cwd: chatCwd, projectRoot: null, projectKey: null, workspaceKind: "chat" } as const;
  }

  const problem = probeDirectory(normalizedCwd, cwd);
  if (problem) return problem;
  if (!allowChat && isChatWorkspacePath(resolveExistingPath(normalizedCwd), resolveExistingPath(getAgentDir()))) {
    return { error: "Chat workspace cannot be added as a project", status: 400 } as const;
  }
  const { projectRoot } = await resolveProject(normalizedCwd);
  if (isChatWorkspacePath(projectRoot)) {
    return { error: "Chat workspace cannot be added as a project", status: 400 } as const;
  }
  if (!allowChat && projectRoot !== normalizedCwd) {
    const rootProblem = probeDirectory(projectRoot, projectRoot);
    if (rootProblem) return rootProblem;
  }
  allowFileRoot(normalizedCwd);
  allowFileRoot(projectRoot);
  return { success: true, cwd: normalizedCwd, projectRoot, projectKey: projectIdentityKey(projectRoot) } as const;
}
