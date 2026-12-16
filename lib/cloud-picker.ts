import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { sanitizeProjectCommandEnvironment } from "./project-command-env";
import { isLocalRequest } from "./remote-access";
import { isApiRequestAllowed, isApiRequestOriginAllowed } from "./request-security";

const run = promisify(execFile);
const headers = { "Cache-Control": "no-store" };

export function isCloudRequest(req: Request) {
  return isLocalRequest(req) && isApiRequestAllowed(req) && isApiRequestOriginAllowed(req)
    && req.headers.get("x-pi-cloud") === "status";
}

export async function pickerResponse(req: Request, load: () => Promise<unknown>) {
  if (!isCloudRequest(req)) {
    return new Response(null, { status: 403, headers });
  }
  // Never pass through CLI errors, task metadata or SSH diagnostics.
  const data = await load().catch(() => undefined);
  return data ? Response.json(data, { headers }) : new Response(null, { status: 503, headers });
}

// Same owner/name grammar as the snapshot controller. Never send a host, shell
// expression or user-supplied API path to gh. All authentication stays on Windows.
function isRepo(name: string) {
  return /^(?=[a-z0-9-]{1,39}\/)[a-z0-9]+(?:-[a-z0-9]+)*\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(name)
    && !/\.git$/i.test(name);
}

async function names(signal: AbortSignal, path: string, filter: string) {
  const { stdout } = await run("gh", ["api", "--hostname", "github.com", path, "--paginate", "--jq", filter], {
    cwd: homedir(), windowsHide: true, signal, timeout: 20000, maxBuffer: 1024 * 1024,
    env: { ...sanitizeProjectCommandEnvironment(process.env), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
  });
  return stdout.split(/\r?\n/).filter(Boolean);
}

export async function repositories(signal: AbortSignal) {
  const repos = await names(signal, "user/repos?per_page=100&sort=pushed", ".[] | select(.archived == false and .disabled == false) | .full_name");
  return { repos: repos.filter(isRepo) };
}

export async function branches(repo: string, signal: AbortSignal) {
  if (!isRepo(repo)) return;
  const [[defaultBranch], branches] = await Promise.all([
    names(signal, `repos/${repo}`, ".default_branch"),
    names(signal, `repos/${repo}/branches?per_page=100`, ".[].name"),
  ]);
  if (!branches.includes(defaultBranch)) return { branches, defaultBranch: "" };
  return { branches: [defaultBranch, ...branches.filter(name => name !== defaultBranch)], defaultBranch };
}
