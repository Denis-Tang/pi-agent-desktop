import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse } from "node:path";
import { promisify } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { CloudControllerIssue, CloudStatus } from "./cloud-status";
import { readGlobalSettings, updateGlobalSettings } from "./global-settings-file";
import { sanitizeProjectCommandEnvironment } from "./project-command-env";

interface Server {
  id: string;
  name: string;
  sshHost: string;
  enabled: boolean;
}

const serverPath = () => join(getAgentDir(), "pi-web", "cloud-servers.json");
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;

// Only an OpenSSH target name is stored. Keys, user, port and host-key aliases
// belong to the user's SSH configuration, never the browser or a project file.
export function parseServers(value: unknown): Server[] | null {
  if (!Array.isArray(value) || value.length > 100) return null;
  const ids = new Set<string>(), names = new Set<string>(), hosts = new Set<string>();
  const servers: Server[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object" || Object.keys(row).length !== 4) return null;
    const { id, name, sshHost, enabled } = row;
    if (typeof id !== "string" || !uuid.test(id) || ids.has(id)
        || typeof name !== "string" || !name.trim() || name.length > 48 || /[\p{Cc}\p{Cf}]/u.test(name)
        || typeof sshHost !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(sshHost)
        || typeof enabled !== "boolean") return null;
    const label = name.trim().toLowerCase(), host = sshHost.toLowerCase();
    if (names.has(label) || hosts.has(host)) return null;
    ids.add(id);
    names.add(label);
    hosts.add(host);
    servers.push({ id, name: name.trim(), sshHost, enabled });
  }
  return servers;
}

function snapshot(file: Record<string, unknown>) {
  if (!Object.keys(file).length) return { servers: [], revision: "0" };
  const servers = parseServers(file.servers);
  if (!servers || typeof file.revision !== "string" || !uuid.test(file.revision)) {
    throw new Error("Invalid server settings");
  }
  return { servers, revision: file.revision };
}

export function readServers() {
  return readGlobalSettings(serverPath(), snapshot);
}

export function saveServers(servers: Server[], revision: string) {
  return updateGlobalSettings(serverPath(), file => {
    if (snapshot(file).revision !== revision) return null;
    const next = { servers, revision: randomUUID() };
    Object.assign(file, next);
    return next;
  });
}

const controllerEnvironmentKeys = new Set([
  "PATH", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
]);

function honorControllerPath() {
  const controller = process.env.PI_WEB_CLOUD_CONTROLLER;
  if (process.platform === "win32" && controller && isAbsolute(controller)
    && parse(controller).root.length > 1 && /\.py$/i.test(controller)) return controller;
}

export async function honorControllerIssue(): Promise<CloudControllerIssue | undefined> {
  const path = honorControllerPath();
  if (!path) return "not-configured";
  if (!(await stat(path).catch(() => null))?.isFile()) return "unavailable";
}

export function honorControllerOptions() {
  const controller = honorControllerPath();
  if (!controller) throw new Error("Cloud tasks require a Windows Honor Cloud controller");
  // Only OS/lookup paths are inherited; gh uses its own local sign-in.
  const env = Object.fromEntries(Object.keys(process.env)
    .filter(key => controllerEnvironmentKeys.has(key.toUpperCase()))
    .map(key => [key, process.env[key]])) as NodeJS.ProcessEnv;
  env.GH_PROMPT_DISABLED = "1";
  return { controller, env };
}

export const loadHonorController = String.raw`
import importlib.util, sys
from pathlib import Path

def load_cloud(controller):
    sys.path.insert(0, str(controller.parent))
    spec = importlib.util.spec_from_file_location('honor_cloud_controller', controller)
    cloud = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cloud)
    # Preserve the controller's pinned SSH host key and dynamic address discovery.
    cloud.SSH[1:1] = ['-oControlMaster=no', '-oControlPath=none', '-oForwardX11=no',
                      '-oGSSAPIDelegateCredentials=no', '-oPermitLocalCommand=no', '-oRemoteCommand=none']
    return cloud
`;

const run = promisify(execFile);
const marker = "pi-cloud-ssh-v1";
const controllerFailed = "pi-cloud-controller-unavailable";
const sshOffline = "pi-cloud-ssh-offline";
const honorStatus = loadHonorController + String.raw`
import json, os
from contextlib import redirect_stderr, redirect_stdout

try:
    with open(os.devnull, 'w') as sink, redirect_stdout(sink), redirect_stderr(sink):
        try:
            cloud = load_cloud(Path(sys.argv[1])) if sys.version_info >= (3, 11) else None
        except Exception:
            cloud = None
        info = cloud.status() if cloud is not None else None
    if cloud is None:
        print('${controllerFailed}')
    elif info['ssh']['online'] is False:
        print('${sshOffline}')
    elif info['ssh']['online'] is True:
        print('${marker}')
        vpn = info['health']['vpn_verified']
        debian = info['debian']['online']
        docker = info['docker']['online']
        if all(type(value) is bool for value in (vpn, debian, docker)):
            print(json.dumps(dict(health=dict(vpn_verified=vpn), debian=dict(online=debian),
                                  docker=dict(online=docker, policy_block=bool(info['docker'].get('policy_block'))))))
except Exception:
    pass  # Never emit controller diagnostics or the unfiltered status payload.
`;
const command = `printf '${marker}\\n'; if test -f "$HOME/.local/bin/honor-worker.py"; then python3 -IB "$HOME/.local/bin/honor-worker.py" status || :; fi`;
const unavailable = { worker: false, vpn: false, debian: false, docker: false };

export function parseProbe(stdout: string) {
  const lines = stdout.split(/\r?\n/);
  const index = lines.indexOf(marker);
  if (index < 0) return { online: false, ...unavailable };
  try {
    const data = JSON.parse(lines.slice(index + 1).join("\n"));
    if (typeof data?.health?.vpn_verified === "boolean" && typeof data.debian?.online === "boolean"
        && typeof data.docker?.online === "boolean") {
      return { online: true, worker: true, vpn: data.health.vpn_verified, debian: data.debian.online,
        docker: data.docker.online && !data.docker.policy_block };
    }
  } catch { /* SSH succeeded but there is no usable task worker. */ }
  return { online: true, ...unavailable };
}

export async function probeServer(id: string, signal: AbortSignal): Promise<CloudStatus | undefined> {
  const server = (await readServers()).servers.find(s => s.id === id && s.enabled);
  if (!server) return;
  if (server.sshHost === "honor-dev" && process.platform === "win32") {
    const offline = { online: false, ...unavailable };
    const controllerIssue = await honorControllerIssue();
    if (controllerIssue) return { ...offline, controllerIssue };
    try {
      const { controller, env } = honorControllerOptions();
      const { stdout } = await run("python", ["-IBS", "-X", "utf8", "-c", honorStatus, controller], {
        cwd: homedir(), env, signal, windowsHide: true, timeout: 50_000, maxBuffer: 4096,
      });
      const result = stdout.trim();
      if (result === controllerFailed) return { ...offline, controllerIssue: "unavailable" };
      if (result === sshOffline) return offline;
      const status = parseProbe(stdout);
      return status.online ? status : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...offline, controllerIssue: "unavailable" };
      return;
    }
  }
  try {
    const { stdout } = await run("ssh", [
      "-T", "-n", "-oBatchMode=yes", "-oConnectTimeout=5", "-oStrictHostKeyChecking=yes",
      "-oForwardAgent=no", "-oClearAllForwardings=yes", "-oPermitLocalCommand=no", "-oRemoteCommand=none",
      "-oControlMaster=no", "-oControlPath=none", server.sshHost, command,
    ], { cwd: homedir(), env: sanitizeProjectCommandEnvironment(process.env), signal,
      windowsHide: true, timeout: 35000, maxBuffer: 1024 * 1024 });
    return parseProbe(stdout);
  } catch {
    return { online: false, ...unavailable };
  }
}
