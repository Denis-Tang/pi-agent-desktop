// Delivery snapshots: the outputs of a Worker turn, copied into an immutable
// per-task folder so the desktop can download and verify them. Design and
// contract: docs/agents/cloud-workspaces.md (P1). This file is the single source
// of the delivery rules; lib/cloud-delivery.ts mirrors the constants and a
// contract test keeps them equal.

export const DELIVERY_MANIFEST_VERSION = 1;
export const MIB = 1024 * 1024;
/** Files above this are listed as skipped ("too-large"). */
export const MAX_FILE_BYTES = 2048 * MIB;
/** Files up to this size download automatically; larger ones wait for the user. */
export const AUTO_DOWNLOAD_BYTES = 200 * MIB;
export const MAX_ITEMS = 500;
export const MAX_TOTAL_BYTES = 4096 * MIB;
/** Free space that must remain on the server after copying a snapshot. */
export const MIN_FREE_BYTES = 1024 * MIB;
/** Deliveries returned by the `deliveries` RPC, newest first. */
export const MAX_LISTED_DELIVERIES = 50;

/** Preview types by lowercase extension. Anything else is `other` and only delivered when declared. */
export const DELIVERY_TYPES = Object.freeze({
  image: Object.freeze(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg']),
  audio: Object.freeze(['mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'aac', 'opus']),
  video: Object.freeze(['mp4', 'webm', 'mov', 'm4v']),
  model: Object.freeze(['glb', 'gltf']),
  document: Object.freeze(['pdf']),
});

/** Ignored-but-wanted build output folders scanned by auto-discovery. */
export const OUTPUT_DIRS = Object.freeze(['dist', 'build', 'out', 'output', 'outputs', 'renders', 'exports', 'public/generated']);

/** Path segments never delivered. Credential files use the same rule as run.mjs. */
export const EXCLUDED_SEGMENTS = Object.freeze(['.git', 'node_modules', '.venv', '__pycache__']);

export const SKIP_REASONS = Object.freeze(['too-large', 'excluded', 'limit', 'unsupported']);

export const DELIVER_TOOL_NAME = 'deliver_outputs';

export function deliveryType(path) {
  const dot = path.lastIndexOf('.');
  const ext = dot < 0 ? '' : path.slice(dot + 1).toLowerCase();
  for (const [type, exts] of Object.entries(DELIVERY_TYPES)) if (exts.includes(ext)) return type;
  return 'other';
}

/**
 * Normalized relative POSIX path inside a repository, or undefined.
 * No absolute paths, drive letters, backslashes, `..`/`.` segments, empty
 * segments or control characters.
 */
export function relativeDeliveryPath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024) return undefined;
  if (/[\\\p{Cc}]/u.test(value) || value.startsWith('/') || /^[a-z]:/i.test(value)) return undefined;
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return undefined;
  return value;
}

// ---------------------------------------------------------------------------
// TODO(P1, Codex): implement the functions below to the contract in
// docs/agents/cloud-workspaces.md. Keep them free of console output; errors
// that may leave the host must be static messages (see worker/main.mjs).
// ---------------------------------------------------------------------------

/**
 * Candidate outputs of a run: changed/untracked files since `since` (epoch ms)
 * from `git status`, plus ignored files under OUTPUT_DIRS; previewable types
 * only. Applies exclusions, link/hard-link checks and size classes.
 * @returns {Promise<{ items: Array<{path:string,type:string,size:number}>, skipped: Array<{path:string,reason:string}> }>}
 */
export async function discoverOutputs(repo, { since, signal } = {}) {
  void repo; void since; void signal;
  throw new Error('discoverOutputs: not implemented');
}

/**
 * Validates `deliver_outputs` items against the repository (same checks as
 * run.mjs guardPath) and returns normalized entries. `.gltf` pulls in its
 * relative `uri` companions.
 */
export async function resolveDeclared(repo, items) {
  void repo; void items;
  throw new Error('resolveDeclared: not implemented');
}

/**
 * Copies declared + discovered files into tasks/<id>/deliveries/<deliveryId>/files,
 * hashes them, dedupes against the previous delivery and atomically writes
 * manifest.json. Returns the manifest, or undefined when nothing is new.
 */
export async function createDelivery(taskDir, repo, { taskId, runKey, title, declared, discovered, source, signal } = {}) {
  void taskDir; void repo; void taskId; void runKey; void title; void declared; void discovered; void source; void signal;
  throw new Error('createDelivery: not implemented');
}

/** Manifests of a task, newest first, at most MAX_LISTED_DELIVERIES. */
export async function listDeliveries(taskDir) {
  void taskDir;
  throw new Error('listDeliveries: not implemented');
}

/**
 * Opens a delivered file for the binary `deliveryRead` frame. `path` must be an
 * item of that manifest; re-checks link/nlink before opening.
 * @returns {Promise<{ size:number, sha256:string, stream: import('node:stream').Readable }>}
 */
export async function openDeliveryFile(taskDir, deliveryId, path, offset) {
  void taskDir; void deliveryId; void path; void offset;
  throw new Error('openDeliveryFile: not implemented');
}
