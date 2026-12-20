import { execFile } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createConnection, isIPv4 } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file.ts";

import { UsbIssue, supportsUsb, validUsbBinding, withUsbTunnel, type UsbBinding } from "./cloud-usb.ts";

type ServerFields = { id: string; name: string; sshHost: string; enabled: boolean };
export type Server = ServerFields & ({ transport?: "ssh"; usb?: never } | { transport: "usb"; usb: UsbBinding });

export const serverPath = () => join(getAgentDir(), "pi-web", "cloud-servers.json");
const aliasPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;

// The USB transport stores a device fingerprint and a phone loopback port.
// SSH keys, user and host-key alias still belong to the user's SSH config.
export function parseServers(value: unknown): Server[] | null {
  if (!Array.isArray(value) || value.length > 100) return null;
  const ids = new Set<string>(), names = new Set<string>(), hosts = new Set<string>();
  const servers: Server[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row)
      || Object.keys(row).some(key => !["id", "name", "sshHost", "enabled", "transport", "usb"].includes(key))) return null;
    const { id, name, sshHost, enabled, transport, usb } = row;
    if (transport === "usb" ? !validUsbBinding(usb)
      : (transport !== undefined && transport !== "ssh") || Object.hasOwn(row, "usb")) return null;
    if (typeof id !== "string" || !uuid.test(id) || ids.has(id)
        || typeof name !== "string" || !name.trim() || name.length > 48 || /[\p{Cc}\p{Cf}]/u.test(name)
        || typeof sshHost !== "string" || aliasPattern.exec(sshHost)?.[0] !== sshHost
        || typeof enabled !== "boolean") return null;
    const label = name.trim().toLowerCase(), host = sshHost.toLowerCase();
    if (names.has(label) || hosts.has(host)) return null;
    ids.add(id);
    names.add(label);
    hosts.add(host);
    const fields = { id, name: name.trim(), sshHost, enabled };
    servers.push(transport === "usb" ? { ...fields, transport, usb }
      : transport === "ssh" ? { ...fields, transport } : fields);
  }
  return servers;
}

export function snapshot(file: Record<string, unknown>) {
  if (!Object.keys(file).length) return { servers: [], revision: "0" };
  const servers = parseServers(file.servers);
  if (!servers || typeof file.revision !== "string" || !uuid.test(file.revision)) {
    throw new Error("Invalid server settings");
  }
  return { servers, revision: file.revision };
}

export class ServerEndpointChanged extends Error {
  constructor() { super("Development server settings changed; retry with the confirmed server"); }
}

// An alias is not a server identity. Re-read by ID to check the caller's
// snapshot, never to select a replacement transport or device for this RPC.
export function assertServerEndpoint(expected: Server) {
  let current: Server | undefined;
  try {
    const file = JSON.parse(readFileSync(serverPath(), "utf8"));
    current = snapshot(file).servers.find(row => row.id === expected.id);
  } catch { throw new ServerEndpointChanged(); }
  if (!expected.enabled || !current?.enabled || current.sshHost !== expected.sshHost
    || (current.transport ?? "ssh") !== (expected.transport ?? "ssh")
    || current.usb?.device !== expected.usb?.device || current.usb?.port !== expected.usb?.port) {
    throw new ServerEndpointChanged();
  }
}

type Entry = { address: string; port: number; verifiedAt: string };
const cachePath = () => join(getAgentDir(), "pi-web", "cloud-hosts.json");

function privateIPv4(address: string) {
  return typeof address === "string" && isIPv4(address)
    && /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(address);
}

function cache(): Record<string, Entry> {
  try {
    const data = JSON.parse(readFileSync(cachePath(), "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return {};
    for (const [id, row] of Object.entries(data as Record<string, Entry>)) {
      if (!uuid.test(id) || !row || Object.keys(row).length !== 3 || !privateIPv4(row.address)
        || !Number.isInteger(row.port) || row.port < 1 || row.port > 65535
        || typeof row.verifiedAt !== "string" || new Date(row.verifiedAt).toISOString() !== row.verifiedAt) return {};
    }
    return data;
  } catch { return {}; }
}

function remember(id: string, entry?: Entry) {
  const file = cachePath(), entries = cache();
  if (entry) entries[id] = entry;
  else delete entries[id];
  mkdirSync(dirname(file), { recursive: true });
  writePrivateFileAtomicSync(file, JSON.stringify(entries, null, 2));
}

export class HostIssue extends Error {
  readonly issue: "host-key" | "missing-alias" | "usb-host-key-alias" | UsbIssue["issue"];
  constructor(issue: HostIssue["issue"]) {
    super(issue === "host-key" ? "SSH host key verification failed"
      : issue === "missing-alias" ? "LAN rediscovery requires HostKeyAlias"
      : issue === "usb-host-key-alias" ? "USB SSH requires HostKeyAlias" : new UsbIssue(issue).message);
    this.issue = issue;
  }
}

class ConnectionFailure extends Error {}

// Never forward SSH stderr. A bare disconnect might be *after* a write.
// Only accept OpenSSH's own connect / pre-banner messages, without other errors.
export function sshFailure(code: unknown, stderr: string, output: boolean) {
  if (code === 255 && !output) {
    if (/host key verification failed|remote host identification has changed|host key .*changed|host key .*strict checking|revoked host key/i.test(stderr)) {
      return new HostIssue("host-key");
    }
    const message = stderr.trim();
    if (/^ssh: connect to host \S+ port \d+: (?:Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable)$/i.test(message)
      // Windows OpenSSH reports a refused non-blocking connect on its first
      // write ("kex_exchange_identification: write: Connection refused"); Git's
      // ssh prints it as a banner-exchange error. Both precede any command.
      || /^(?:Connection timed out during banner exchange|banner exchange: Connection to \S+ port \d+: (?:Connection timed out|Connection refused)|kex_exchange_identification: (?:Connection closed by remote host|read: Connection reset by peer|(?:read|write): Connection refused))(?:\r?\nConnection (?:closed|reset) by \S+ port \d+)?$/i.test(message)) {
      return new ConnectionFailure("SSH connection failed");
    }
  }
  return Error("Worker SSH request failed");
}

export const sshProcessOptions = () => ({
  windowsHide: true, cwd: homedir(),
  env: Object.fromEntries(Object.keys(process.env)
    .filter(key => /^(PATH|HOME|USERPROFILE|SYSTEMROOT|WINDIR|TEMP|TMP|APPDATA|LOCALAPPDATA|PROGRAMDATA|SSH_AUTH_SOCK)$/i.test(key))
    .map(key => [key, process.env[key]])) as NodeJS.ProcessEnv,
});

export function sshOptions(host: string, command: string, address?: string, saved = true) {
  if (aliasPattern.exec(host)?.[0] !== host) throw Error("Invalid worker request");
  if (address !== undefined && !isIPv4(address)) throw Error("Invalid SSH address");
  const args = ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=8",
    "-oForwardAgent=no", "-oForwardX11=no", "-oClearAllForwardings=yes", "-oPermitLocalCommand=no",
    "-oRemoteCommand=none", "-oControlMaster=no", "-oControlPath=none"];
  // Strictly verify by the configured name. Disable OpenSSH's two automatic
  // known_hosts writers (learning additional keys and recording IPs).
  if (saved) args.push("-oUpdateHostKeys=no", "-oCheckHostIP=no");
  if (address) args.push("-oHostName=" + address);
  return [...args, host, command];
}

export function sshText(args: string[], input: string, timeout: number, signal?: AbortSignal, executable = "ssh") {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(executable, args, {
      ...sshProcessOptions(), timeout, maxBuffer: 4194304, signal,
    }, (error, stdout, stderr) => error ? reject(sshFailure(error.code, stderr, !!stdout)) : resolve(stdout));
    child.stdin?.on("error", () => { /* execFile reports early exit */ });
    child.stdin?.end(input);
  });
}

type SshInvocation = { executable: string; args: string[] };

export async function withUsbSsh<T>(host: string, usb: UsbBinding, command: string, signal: AbortSignal | undefined,
  run: (invocation: SshInvocation) => Promise<T>) {
  try {
    if (!supportsUsb()) throw new UsbIssue("usb-setup");
    const windows = process.env.SystemRoot ?? process.env.WINDIR;
    if (!windows || !isAbsolute(windows)) throw new UsbIssue("usb-setup");
    const executable = join(windows, "System32", "OpenSSH", "ssh.exe");
    const base = sshOptions(host, command, "127.0.0.1").slice(0, -2);
    // CLI options win over the alias's ProxyCommand/ProxyJump and HostName.
    // The only TCP destination OpenSSH receives is the local one-shot tunnel.
    base.push("-oProxyCommand=none", "-oCanonicalizeHostname=no", "-oControlPersist=no");
    const config = await sshText(["-G", ...base, host], "", 3000, signal, executable);
    const alias = /^hostkeyalias\s+([^\r\n]+)\r?$/im.exec(config)?.[1];
    if (!alias || !/^[a-zA-Z0-9_.:[\]-]+$/.test(alias) || alias.toLowerCase() === "none") {
      throw new HostIssue("usb-host-key-alias");
    }
    return await withUsbTunnel(usb, signal, port => run({ executable,
      args: [...base, `-oHostKeyAlias=${alias}`, "-p", String(port), host, command],
    }));
  } catch (error) {
    if (error instanceof UsbIssue) throw new HostIssue(error.issue);
    throw error;
  }
}

export async function withWorkerTransport<T>(server: Server, command: string,
  signal: AbortSignal | undefined, verify: Verify, run: (invocation: SshInvocation) => Promise<T>) {
  const { sshHost: host, id } = server ?? {};
  if (typeof host !== "string" || aliasPattern.exec(host)?.[0] !== host || typeof id !== "string" || !uuid.test(id)) {
    throw Error("Invalid worker request");
  }
  function check(activeSignal?: AbortSignal) { activeSignal?.throwIfAborted(); assertServerEndpoint(server); }
  check(signal);
  if (server.transport === "usb") {
    return { value: await withUsbSsh(host, server.usb, command, signal, invocation => {
      check(signal); // USB enumeration and the tunnel handshake can take time.
      return run(invocation);
    }), address: undefined };
  }
  return withCloudHost(host, id, signal, (address, probeSignal) => {
    // Discovery is shared; the first caller may have been cancelled while
    // another still needs this read-only candidate probe.
    check(probeSignal);
    return verify(address, probeSignal);
  }, address => {
    check(signal); // A cache lookup/rediscovery may have happened in the interim.
    return run({ executable: "ssh", args: sshOptions(host, command, address) });
  });
}

async function resolveHost(host: string, signal?: AbortSignal) {
  if (!aliasPattern.test(host)) throw Error("Invalid worker request");
  const config = await sshText(["-G", host], "", 3000, signal).catch(() => "");
  const address = /^hostname\s+(\S+)$/im.exec(config)?.[1] ?? "";
  const port = Number(/^port\s+(\d+)$/im.exec(config)?.[1]);
  if (!privateIPv4(address) || !Number.isInteger(port) || port < 1 || port > 65535) return;
  const prefix = address.slice(0, address.lastIndexOf(".") + 1);
  const local = new Set<string>();
  for (const i of Object.values(networkInterfaces()).flat()) {
    if (i?.family === "IPv4" && !i.internal && i.address.startsWith(prefix)) local.add(i.address);
  }
  if (!local.size) return;
  const alias = /^hostkeyalias\s+(\S+)$/im.exec(config)?.[1];
  return { prefix, address, port, local, pinned: !!alias && alias.toLowerCase() !== "none" };
}

type Lan = NonNullable<Awaited<ReturnType<typeof resolveHost>>>;
function candidate(lan: Lan, address: string) {
  return address.startsWith(lan.prefix) && !/\.(0|255)$/.test(address)
    && address !== lan.address && !lan.local.has(address);
}

// Also used by the legacy readiness checks following a Settings Worker probe.
export function cachedHost(host: string, id: string, signal?: AbortSignal) {
  const entry = cache()[id];
  if (!entry) return;
  return resolveHost(host, signal).then(lan => {
    if (lan?.pinned && lan.port === entry.port && candidate(lan, entry.address)) return entry.address;
  });
}

function open(address: string, port: number, signal: AbortSignal) {
  return new Promise<boolean>(resolve => {
    const socket = createConnection({ host: address, port });
    function finish(ok: boolean) {
      signal.removeEventListener("abort", cancel);
      socket.destroy();
      resolve(ok);
    }
    const cancel = () => finish(false);
    signal.addEventListener("abort", cancel, { once: true });
    socket.setTimeout(450);
    socket.once("timeout", cancel).once("error", cancel).once("connect", () => finish(true));
  });
}

type Verify = (address: string, signal: AbortSignal) => Promise<unknown>;
async function discover(id: string, lan: Lan, verify: Verify, stop: AbortController, failed?: string) {
  const timer = setTimeout(() => stop.abort(), 15000);
  let next = 1, found: string | undefined;
  async function search() {
    while (!stop.signal.aborted && next <= 254) {
      const address = lan.prefix + next++;
      if (address === failed || !candidate(lan, address) || !await open(address, lan.port, stop.signal)) continue;
      if (stop.signal.aborted) return;
      try { await verify(address, stop.signal); } catch { continue; }
      if (stop.signal.aborted) return;
      found = address;
      stop.abort();
    }
  }
  try {
    await Promise.all(Array.from({ length: 16 }, search));
    if (found) remember(id, { address: found, port: lan.port, verifiedAt: new Date().toISOString() });
    return found;
  } finally {
    stop.abort();
    clearTimeout(timer);
  }
}

type Flight = { stop: AbortController; result: Promise<string | undefined>; waiting: number };
declare global {
  var __piHostDiscovery: Map<string, Flight> | undefined;
}
const flights = globalThis.__piHostDiscovery ??= new Map();

// A cancelled download must not cancel another RPC's search.
async function rediscover(host: string, id: string, lan: Lan, verify: Verify, failed?: string, signal?: AbortSignal) {
  const key = [cachePath(), id, host, lan.address, lan.port].join("|");
  let flight = flights.get(key);
  if (!flight) {
    const stop = new AbortController();
    flight = { stop, waiting: 0, result: discover(id, lan, verify, stop, failed) };
    flights.set(key, flight);
  }
  flight.waiting++;
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([flight.result, cancelled.promise]);
  } finally {
    signal?.removeEventListener("abort", abort);
    if (--flight.waiting === 0) {
      flights.delete(key);
      flight.stop.abort();
    }
  }
}

export async function withCloudHost<T>(host: string, id: string | undefined, signal: AbortSignal | undefined,
  verify: Verify, run: (address?: string) => Promise<T>) {
  if (id !== undefined && !uuid.test(id)) throw Error("Invalid worker request");
  signal?.throwIfAborted();
  async function runAtAddress(address: string) {
    try {
      return { value: await run(address), address };
    } catch (error) {
      if (error instanceof ConnectionFailure && id && cache()[id]?.address === address) remember(id);
      throw error;
    }
  }

  const lookup = id ? cachedHost(host, id, signal) : undefined;
  const cached = lookup && await lookup;
  signal?.throwIfAborted();
  if (cached) {
    try {
      return await runAtAddress(cached);
    } catch (error) {
      if (!(error instanceof ConnectionFailure)) throw error;
    }
  }
  try {
    return { value: await run(), address: undefined };
  } catch (error) {
    if (!id || !(error instanceof ConnectionFailure) || signal?.aborted) throw error;
    const lan = await resolveHost(host, signal);
    if (!lan) throw error;
    if (!lan.pinned) throw new HostIssue("missing-alias");
    signal?.throwIfAborted();
    const recent = cache()[id];
    const address = recent?.port === lan.port && candidate(lan, recent.address)
      ? recent.address : await rediscover(host, id, lan, verify, cached, signal);
    signal?.throwIfAborted();
    if (!address) throw error;
    return runAtAddress(address);
  }
}
