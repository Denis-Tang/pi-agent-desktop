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
const ownerName = /^(?=.{1,39}$)[a-z0-9]+(?:-[a-z0-9]+)*$/i;

function isRepo(name: string) {
  const [owner, repo, extra] = name.split("/");
  return extra === undefined && ownerName.test(owner) && /^[a-z0-9_.-]{1,100}$/i.test(repo ?? "")
    && !/^\.{1,2}$|\.git$/i.test(repo);
}

const pageSize = 25;
// GitHub Search exposes at most 1,000 results. The same bound prevents
// random branch page requests from walking an unbounded number of cursors.
const maxPage = 1000 / pageSize;

function searchParams(params: URLSearchParams) {
  const pageParam = params.get("page") ?? "1";
  const page = Number(pageParam);
  if (!/^[1-9]\d*$/.test(pageParam) || page > maxPage) return;
  const query = (params.get("q") ?? "").trim();
  if (query.length > 255) return;
  return { query, page };
}

async function github(signal: AbortSignal, path: string, args: string[]) {
  signal.throwIfAborted();
  return (await run("gh", ["api", "--hostname", "github.com", path, ...args], {
    cwd: homedir(), windowsHide: true, signal, timeout: 20000, maxBuffer: 1024 * 1024,
    env: { ...sanitizeProjectCommandEnvironment(process.env), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
  })).stdout;
}

function responseStatus(stdout: unknown) {
  return typeof stdout === "string" ? /^HTTP\/\S+ (\d{3})(?:[ \r\n]|$)/.exec(stdout)?.[1] : undefined;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(name => typeof name === "string")) throw new Error("Invalid GitHub response");
  return value;
}

const noRepos = { repos: [], hasMore: false };
const repoOwner = (repo: string) => repo.split("/", 1)[0].toLowerCase();

async function authenticatedLogin(signal: AbortSignal) {
  const [login] = strings(JSON.parse(await github(signal, "user", ["--jq", "[.login]"])));
  if (!ownerName.test(login ?? "")) throw new Error("Invalid GitHub account");
  return login.toLowerCase();
}

async function exactRepository(login: string, query: string, signal: AbortSignal) {
  let stdout;
  try {
    stdout = await github(signal, `repos/${query}`, ["--include", "--jq", "{full_name, archived, disabled, private, visibility, permissions}"]);
  } catch (error) {
    // GitHub also returns 404 for private repositories the current token cannot see.
    if (responseStatus((error as { stdout?: unknown })?.stdout) === "404") return noRepos;
    throw error;
  }
  const { data } = restResult(stdout);
  const repo = data as {
    full_name?: string; archived?: boolean; disabled?: boolean; private?: boolean; visibility?: string;
    permissions?: { triage?: boolean; push?: boolean; maintain?: boolean; admin?: boolean };
  } | null;
  if (typeof repo?.full_name !== "string" || repo.full_name.toLowerCase() !== query || repo.archived !== false || repo.disabled !== false) return noRepos;
  // A public repo with only `pull` is visible to anyone. Only ownership or a
  // permission beyond public read proves that it belongs in the picker.
  const permissions = repo.permissions;
  if (repoOwner(query) !== login && repo.private !== true && repo.visibility !== "internal"
      && ![permissions?.triage, permissions?.push, permissions?.maintain, permissions?.admin].includes(true)) return noRepos;
  return { repos: [repo.full_name], hasMore: false };
}

function restResult(stdout: string) {
  const boundary = /\r?\n\r?\n/.exec(stdout);
  if (!boundary) throw new Error("Missing GitHub response headers");
  const data: unknown = JSON.parse(stdout.slice(boundary.index + boundary[0].length));
  const headers = stdout.slice(0, boundary.index);
  return { data, hasMore: /^link:[^\r\n]+;\s*rel="next"(?:\s*,|\s*$)/im.test(headers) };
}

export async function repositories(params: URLSearchParams, signal: AbortSignal) {
  const search = searchParams(params);
  if (!search) return;
  const { page } = search;
  const query = search.query.toLowerCase();
  const exact = isRepo(query);
  // Repository names are ASCII. Reject external GitHub search syntax instead
  // of letting it add or override owner qualifiers.
  if ((!exact && !/^[a-z0-9_.-]{1,100}$/.test(query)) || (exact && page !== 1)) return noRepos;
  const owner = await authenticatedLogin(signal);
  if (exact) return exactRepository(owner, query, signal);
  const path = `search/repositories?${new URLSearchParams({
    q: `"${query}" in:name user:${owner} archived:false fork:true`, per_page: String(pageSize), page: String(page),
  })}`;
  const { data, hasMore } = restResult(await github(signal, path, ["--include", "--jq",
    "[.items[] | select(.archived == false and .disabled == false) | .full_name]"]));
  return { repos: strings(data).filter(name => isRepo(name) && repoOwner(name) === owner), hasMore: hasMore && page < maxPage };
}

const branchQuery = `query($owner: String!, $name: String!, $filter: String, $after: String) {
  repository(owner: $owner, name: $name, followRenames: false) {
    defaultBranchRef { name }
    refs(refPrefix: "refs/heads/", query: $filter, first: ${pageSize + 2}, after: $after, orderBy: {field: ALPHABETICAL, direction: ASC}) {
      edges { cursor node { name } }
    }
  }
}`;

async function queryBranches(repo: string, query: string, after: string | undefined, signal: AbortSignal) {
  const [owner, name] = repo.split("/");
  const args = ["-f", `query=${branchQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`];
  if (query) args.push("-f", `filter=${query}`);
  if (after) args.push("-f", `after=${after}`);
  const { data } = JSON.parse(await github(signal, "graphql", args)) as { data?: { repository?: {
    defaultBranchRef: { name: string } | null;
    refs: { edges: { cursor: string; node: { name: string } }[] };
  } } };
  const repository = data?.repository;
  if (!repository || !Array.isArray(repository.refs?.edges)) throw new Error("Missing GitHub branches");
  return repository;
}

// Cache only checkpoints, not branch names. Next pages still come from GitHub
// with the current credentials; we just don't repeat queries for earlier pages.
const branchCheckpoints = new Map<string, { cursor: string; expires: number }>();

export async function branches(params: URLSearchParams, reqSignal: AbortSignal) {
  const repo = params.get("repo") ?? "";
  const search = searchParams(params);
  if (!isRepo(repo) || !search) return;
  const { query, page } = search;
  const signal = AbortSignal.any([reqSignal, AbortSignal.timeout(25_000)]);
  const key = (number: number) => JSON.stringify([repo.toLowerCase(), query, number]);
  let cursor: string | undefined;
  let currentPage = page;
  for (; currentPage > 1; currentPage--) {
    const checkpoint = branchCheckpoints.get(key(currentPage));
    if (checkpoint && checkpoint.expires > Date.now()) { cursor = checkpoint.cursor; break; }
  }
  for (;;) {
    const { defaultBranchRef, refs } = await queryBranches(repo, query, cursor, signal);
    const defaultBranch = defaultBranchRef?.name ?? "";
    const matchesDefault = defaultBranch && defaultBranch.toLowerCase().includes(query.toLowerCase());
    const branches = currentPage === 1 && matchesDefault ? [defaultBranch] : [];
    let hasMore = false;
    for (const edge of refs.edges) {
      const name = edge.node?.name;
      if (typeof name !== "string" || typeof edge.cursor !== "string") throw new Error("Invalid GitHub branch");
      if (name !== defaultBranch) {
        if (branches.length === pageSize) { hasMore = true; break; }
        branches.push(name);
      }
      cursor = edge.cursor;
    }
    hasMore = hasMore && currentPage < maxPage;
    if (hasMore && cursor) {
      if (branchCheckpoints.size >= 128) branchCheckpoints.delete(branchCheckpoints.keys().next().value!);
      branchCheckpoints.set(key(currentPage + 1), { cursor, expires: Date.now() + 60_000 });
    }
    if (currentPage === page) return { branches, defaultBranch, hasMore };
    if (!hasMore) return { branches: [], defaultBranch, hasMore: false };
    currentPage++;
  }
}
