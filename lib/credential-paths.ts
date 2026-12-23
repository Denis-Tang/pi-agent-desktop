import { realpathSync } from "fs";
import path from "path";
import { defaultAgentDir } from "./agent-dir.ts";
import { userHome } from "./user-home.ts";

/**
 * Credential stores under the home directory that /api/files never reads,
 * lists or writes into, even when a session's cwd is the home directory.
 * Reaching the API already grants a shell to whoever drives the agent, but a
 * network-exposed server behind a password would otherwise hand over private
 * keys and provider tokens with one GET, without a prompt or a transcript.
 * Project files such as `.env` stay viewable: they belong to the workspace.
 */
const PI_AGENT_CREDENTIAL_FILES = [
  "auth.json",
  "models.json",
  "mcp.json",
  "mcp-auth.json",
  "web-push.json",
  "web-search.json",
  "pi-web/relay-identity.json",
  "pi-web/relay.json",
  "pi-web/settings.json",
] as const;

const CREDENTIAL_PATHS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker/config.json",
  ".config/gcloud",
  ".config/gh/hosts.yml",
  ".password-store",
  ".netrc",
  ".git-credentials",
  ".pgpass",
  ".npmrc",
  // pi's own stores of provider keys, MCP secrets and tokens, and private keys.
  ...[".pi", ".pi-studio", ".pi-beta"].flatMap((profile) =>
    PI_AGENT_CREDENTIAL_FILES.map((file) => `${profile}/agent/${file}`)),
] as const;

// Default macOS and Windows volumes are case-insensitive: `~/.SSH/id_rsa` opens the key.
const caseInsensitive = process.platform === "darwin" || process.platform === "win32";

function comparable(value: string): string {
  const resolved = path.resolve(value);
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}

function isUnder(target: string, base: string): boolean {
  return target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

function withRealpath(dir: string): string[] {
  const out = [comparable(dir)];
  try {
    out.push(comparable(realpathSync.native(dir)));
  } catch {
    // Missing or unreadable path: the lexical form still applies.
  }
  return out;
}

/** Whether `target`, or the file a link at `target` points to, is a credential store. */
export function isCredentialPath(target: string, home: string = userHome()): boolean {
  const candidates = withRealpath(target);
  const homes = withRealpath(home);
  const matchesHomeStore = candidates.some((candidate) => homes.some((base) =>
    CREDENTIAL_PATHS.some((entry) => isUnder(candidate, comparable(path.join(base, entry))))));
  if (matchesHomeStore) return true;

  // Also protect the active agent dir when PI_CODING_AGENT_DIR points outside ~/.pi/agent.
  const agentDirs = withRealpath(defaultAgentDir());
  return candidates.some((candidate) => agentDirs.some((agentDir) =>
    PI_AGENT_CREDENTIAL_FILES.some((file) => isUnder(candidate, comparable(path.join(agentDir, file))))));
}
