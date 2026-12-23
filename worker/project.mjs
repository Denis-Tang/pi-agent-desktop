// P3 persistent cloud projects: the source of truth for the project layout,
// the persistent tool environment, setup scripts and session lifecycle rules.
// lib/worker-projects.ts mirrors these rules and
// lib/worker-projects.contract.test.mjs keeps both sides equal.
// Design: docs/agents/cloud-workspaces.md#p3-持久云项目.
//
// A cloud project is (server, GitHub repository). On the server it is
//   projects/<owner>/<name>/
//     project.json         { schema, repo, setup?, createdAt, updatedAt }
//     environment/         persistent caches and tools, kept across sessions
//       cache/<tool>/      npm, pnpm, yarn, corepack, pip, uv, go, playwright
//       tools/             npm -g prefix, cargo, python user base, go, uv tools
//       tools/bin/         on PATH for every run and setup script
//   locks/projects/<owner>/<name>.lock   project lock, outside the deletable project dir
// Sessions stay in tasks/<id>/ with their own full clone in repo/ (P1/P2 layout,
// unchanged). A shared mirror + linked worktrees was reviewed and deferred: it
// breaks P1 output discovery (.git must be a directory), lets one session's git
// config reach the Worker's own git operations, and changes publish semantics.
// It may come back once device measurements show cloning is the bottleneck.
//
// Trust: the agent, setup scripts and the Worker share one Unix user. The
// guards here prevent mistakes; they are not a sandbox, and nothing isolates
// one project from another. Use trusted repositories only (as since P1).
import { join } from 'node:path';

export const PROJECT_SCHEMA_VERSION = 1;
/** The first Worker version with projects, worktree sessions and the persistent environment. */
export const MIN_PROJECT_WORKER_VERSION = '0.4.0';

/** A repository file the user may already keep for Antigravity: `{ "install": "<command>" }`. */
export const REPO_ENVIRONMENT_FILE = '.agents/environment.json';
/** Project setup script (set on the desktop), and the repository install command. */
export const MAX_SETUP_SCRIPT_BYTES = 16 * 1024;
/** One setup phase (repo install, then project script) may run this long before it is killed. */
export const SETUP_TIMEOUT_MS = 30 * 60 * 1000;
/** The tail of setup output kept in runs/<runKey>/setup.log and shown on the desktop. */
export const SETUP_LOG_TAIL_BYTES = 64 * 1024;

/**
 * Unfinished session checkouts kept per project. Creating a session beyond
 * this finishes the oldest idle sessions whose work is safe to remove (see
 * validFinishRequest); never a running, dirty or unpushed one. If none
 * qualifies the new session is still created.
 */
export const MAX_PROJECT_CHECKOUTS = 20;

/** Why a session's worktree cannot be removed without `force`. */
export const FINISH_BLOCKERS = Object.freeze(['running', 'dirty', 'unpushed']);

const repoPattern = /^(?=[a-z0-9-]{1,39}\/)([a-z0-9]+(?:-[a-z0-9]+)*)\/(?!\.{1,2}$)([a-z0-9_.-]{1,100})$/i;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The project of a repository: GitHub names are case-insensitive, so the
 * directory is lowercase. Returns undefined for anything that is not owner/name.
 */
export function projectKey(repo) {
  if (typeof repo !== 'string' || /\.git$/i.test(repo)) return undefined;
  const match = repoPattern.exec(repo);
  return match ? { owner: match[1].toLowerCase(), name: match[2].toLowerCase() } : undefined;
}

/** <root>/projects/<owner>/<name>; throws for an invalid repository. */
export function projectDir(root, repo) {
  const key = projectKey(repo);
  if (!key) throw new Error('Invalid repository');
  return join(root, 'projects', key.owner, key.name);
}

/**
 * The project lock, outside the project directory so deleting a project
 * cannot leave two lock files. Lock order everywhere: project lock, then task
 * locks; destructive project operations take task locks non-blocking and
 * refuse when one is busy.
 */
export function projectLockPath(root, repo) {
  const key = projectKey(repo);
  if (!key) throw new Error('Invalid repository');
  return join(root, 'locks', 'projects', key.owner, `${key.name}.lock`);
}

/**
 * Environment variables that point every package manager and tool installer of
 * a run (and of its setup script) at the project's persistent directories.
 * Only paths: credentials never enter the tool environment. HOME stays the
 * per-run temporary directory.
 */
export function projectEnvironment(env) {
  const cache = (name) => join(env, 'cache', name);
  const tools = join(env, 'tools');
  return {
    PI_PROJECT_ENV: env,
    npm_config_cache: cache('npm'),
    npm_config_prefix: tools, // npm i -g -> tools/bin
    npm_config_store_dir: cache('pnpm'),
    PNPM_HOME: join(tools, 'pnpm'),
    YARN_CACHE_FOLDER: cache('yarn'),
    COREPACK_HOME: cache('corepack'),
    PIP_CACHE_DIR: cache('pip'),
    PYTHONUSERBASE: join(tools, 'python'), // pip install --user -> tools/python/bin
    UV_CACHE_DIR: cache('uv'),
    UV_TOOL_DIR: join(tools, 'uv'),
    UV_TOOL_BIN_DIR: join(tools, 'bin'),
    UV_PYTHON_INSTALL_DIR: join(tools, 'uv-python'),
    // Not RUSTUP_HOME: pointing it here would hide an installed toolchain.
    CARGO_HOME: join(tools, 'cargo'),
    GOPATH: join(tools, 'go'),
    GOMODCACHE: cache('go-mod'),
    GOCACHE: cache('go-build'),
    GOBIN: join(tools, 'bin'),
    PLAYWRIGHT_BROWSERS_PATH: cache('ms-playwright'),
  };
}

/** Directories prepended to PATH, most specific first. */
export function projectPath(env) {
  const tools = join(env, 'tools');
  return [join(tools, 'bin'), join(tools, 'pnpm'), join(tools, 'cargo', 'bin'), join(tools, 'python', 'bin')];
}

/** Every variable projectEnvironment() sets, for tests and documentation. */
export const PROJECT_ENVIRONMENT_KEYS = Object.freeze(Object.keys(projectEnvironment('/x')));

// ------------------------------------------------------------------ setup

/** A setup script or install command: non-empty, at most MAX_SETUP_SCRIPT_BYTES, no NUL. */
export function validSetupScript(value) {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0')
    && Buffer.byteLength(value) <= MAX_SETUP_SCRIPT_BYTES;
}

/**
 * The install command of a repository's .agents/environment.json, or undefined.
 * Other fields (Antigravity's terminal tabs) are ignored; anything malformed
 * is ignored as a whole rather than half-applied.
 */
export function repoInstallCommand(text) {
  let data;
  try { data = JSON.parse(text); } catch { return undefined; }
  if (!isObject(data) || data.install === undefined) return undefined;
  return validSetupScript(data.install) ? data.install : undefined;
}

// --------------------------------------------------------------- requests

// Validators check the fields they need and ignore others: the desktop's
// transport adds routing fields such as serverId.

/** `{action:'projects'}`: list projects with sizes and session counts. */
export function validProjectsRequest(req) {
  return isObject(req) && req.action === 'projects';
}

function isReservedWorkspaceRepo(repo) {
  if (typeof repo !== 'string') return false;
  const [owner, key, extra] = repo.toLowerCase().split('/');
  return extra === undefined && (owner === 'pi-workspace' || owner === 'pi-scratch') && key?.length === 36 && uuid.test(key);
}

/** `{action:'projectSet', repo, setup}`: setup is a script or null to remove it. */
export function validProjectSetRequest(req) {
  return isObject(req) && req.action === 'projectSet' && !!projectKey(req.repo) && !isReservedWorkspaceRepo(req.repo)
    && (req.setup === null || validSetupScript(req.setup));
}

/** `{action:'clearCache', repo}`: empty environment/cache (tools stay). Refused while a session of the project runs. */
export function validClearCacheRequest(req) {
  return isObject(req) && req.action === 'clearCache' && !!projectKey(req.repo) && !isReservedWorkspaceRepo(req.repo);
}

/**
 * `{action:'deleteProject', repo, confirm}`: force-finishes every unfinished
 * session of the project (removing its checkout) and removes the project
 * directory (environment and project.json); transcripts and deliveries stay. `confirm`
 * must repeat the repository exactly, typed by the user. Refused while any
 * session of the project runs.
 */
export function validDeleteProjectRequest(req) {
  return isObject(req) && req.action === 'deleteProject' && !!projectKey(req.repo) && !isReservedWorkspaceRepo(req.repo)
    && typeof req.confirm === 'string' && req.confirm === req.repo;
}

/**
 * `{action:'finish', id, force?}`: remove a session's checkout. Without force it
 * is refused with `{blocked: <FINISH_BLOCKERS item>}` unless the session is idle
 * and its content is safe to drop: the checkout's full content tree (tracked and
 * untracked, not ignored; as in git.mjs snapshot()) equals the tree it started
 * from, or the tree of the last publication commit confirmed pushed; the real
 * index holds nothing that is neither in HEAD nor in that tree; and there are no
 * unmerged paths. A merged PR alone never proves this ('dirty': published, then
 * changed; 'unpushed': never published). Ignored files are discarded with the
 * checkout (outputs were already packaged by P1). `force` (the user confirmed
 * losing the changes) still refuses a running session.
 */
export function validFinishRequest(req) {
  return isObject(req) && req.action === 'finish' && typeof req.id === 'string' && uuid.test(req.id)
    && (req.force === undefined || req.force === true);
}
