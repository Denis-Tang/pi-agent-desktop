// P3 persistent cloud projects: the source of truth for the project layout,
// the persistent tool environment, setup scripts and session lifecycle rules.
// lib/worker-projects.ts mirrors these rules and
// lib/worker-projects.contract.test.mjs keeps both sides equal.
// Design: docs/agents/cloud-workspaces.md#p3-持久云项目.
//
// A cloud project is (server, GitHub repository). On the server it is
//   projects/<owner>/<name>/
//     project.json         { schema, repo, setup?, createdAt, updatedAt }
//     mirror.git/          one shared clone; every session is a linked worktree of it
//     environment/         persistent caches and tools, kept across sessions
//       cache/<tool>/      npm, pnpm, yarn, pip, uv, go, playwright
//       tools/             npm -g prefix, cargo, python user base, go, uv tools
//       tools/bin/         on PATH for every run and setup script
//     .lock                serializes mirror fetches and worktree add/remove (flock)
// Sessions stay in tasks/<id>/ (P1/P2 layout, no migration); for a P3 session
// tasks/<id>/repo is a linked worktree of the project's mirror.git.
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
 * Worktrees kept per project. Creating a session beyond this finishes the
 * oldest idle sessions that are clean and whose work is on GitHub; never a
 * running, dirty or unpushed one.
 */
export const MAX_PROJECT_WORKTREES = 20;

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
    PIP_CACHE_DIR: cache('pip'),
    PYTHONUSERBASE: join(tools, 'python'), // pip install --user -> tools/python/bin
    UV_CACHE_DIR: cache('uv'),
    UV_TOOL_DIR: join(tools, 'uv'),
    UV_TOOL_BIN_DIR: join(tools, 'bin'),
    UV_PYTHON_INSTALL_DIR: join(tools, 'uv-python'),
    CARGO_HOME: join(tools, 'cargo'),
    RUSTUP_HOME: join(tools, 'rustup'),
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

/** `{action:'projects'}`: list projects with sizes and session counts. */
export function validProjectsRequest(req) {
  return isObject(req) && req.action === 'projects' && Object.keys(req).length === 1;
}

/** `{action:'projectSet', repo, setup}`: setup is a script or null to remove it. */
export function validProjectSetRequest(req) {
  return isObject(req) && req.action === 'projectSet' && !!projectKey(req.repo)
    && (req.setup === null || validSetupScript(req.setup));
}

/** `{action:'clearCache', repo}`: empty environment/cache (tools stay). Refused while a session of the project runs. */
export function validClearCacheRequest(req) {
  return isObject(req) && req.action === 'clearCache' && !!projectKey(req.repo);
}

/**
 * `{action:'deleteProject', repo, confirm}`: removes mirror, environment and every
 * session worktree of the project (transcripts and deliveries stay). `confirm`
 * must repeat the repository exactly, typed by the user. Refused while any
 * session of the project runs.
 */
export function validDeleteProjectRequest(req) {
  return isObject(req) && req.action === 'deleteProject' && !!projectKey(req.repo)
    && typeof req.confirm === 'string' && req.confirm === req.repo;
}

/**
 * `{action:'finish', id, force?}`: remove a session's worktree. Without force it
 * is refused with `{blocked: <FINISH_BLOCKERS item>}` unless the session is idle,
 * has no uncommitted changes and its work is on GitHub (published and pushed, or
 * merged). `force` (the user confirmed losing unpushed work) still refuses a
 * running session.
 */
export function validFinishRequest(req) {
  return isObject(req) && req.action === 'finish' && typeof req.id === 'string' && uuid.test(req.id)
    && (req.force === undefined || req.force === true);
}
