// Windows ADB's text device list can omit the USB bus path. The tracker proto
// reports USB vs SOCKET explicitly, including when USB and Wi-Fi are both on.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

export type UsbBinding = { device: string; port: number };
export type UsbDevice = { device: string; model: string };
type AttachedDevice = UsbDevice & { id: string; ready: boolean };
const loopback = "127.0.0.1";
const adbPort = 5037;
const exec = promisify(execFile);

export function validUsbBinding(value: unknown): value is UsbBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { device, port } = value as UsbBinding;
  return Object.keys(value).length === 2 && typeof device === "string" && /^[a-f0-9]{64}$/.test(device)
    && Number.isInteger(port) && port >= 1 && port <= 65535;
}

export class UsbIssue extends Error {
  readonly issue: "usb-setup" | "usb-device";
  constructor(issue: UsbIssue["issue"]) {
    super(issue === "usb-setup" ? "USB requires Windows and current Android Platform Tools" : "Selected USB device or phone SSH port unavailable");
    this.issue = issue;
  }
}

export function parseUsbDevices(frame: string): AttachedDevice[] {
  const devices: AttachedDevice[] = [];
  for (const match of frame.matchAll(/^device \{\r?\n([^}]*?)^\}/gm)) {
    const body = match[1];
    if (!/^  connection_type: USB\r?$/m.test(body)) continue;
    // Hash the proto-escaped serial, not the transient connection/transport id.
    const serial = /^  serial: "(.+)"\r?$/m.exec(body)?.[1];
    const id = /^  transport_id: ([1-9]\d{0,18})\r?$/m.exec(body)?.[1];
    if (!serial || !id) continue;
    const device = createHash("sha256").update(serial).digest("hex");
    const model = /^  model: "([\w .+-]{1,80})"\r?$/m.exec(body)?.[1]?.replaceAll("_", " ") ?? "";
    devices.push({ device, model, id, ready: /^  state: DEVICE\r?$/m.test(body) });
  }
  return devices.filter(row => row.ready && devices.filter(other => other.device === row.device).length === 1);
}

function readBytes(socket: Socket, size: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    function cleanup() {
      signal.removeEventListener("abort", abort);
      socket.off("readable", read).off("close", closed);
    }
    function abort() { cleanup(); reject(signal.reason); }
    function closed() { cleanup(); reject(Error("ADB disconnected")); }
    function read() {
      const data: Buffer | null = socket.read(size);
      if (data?.length === size) { cleanup(); resolve(data); }
      else if (socket.destroyed || socket.readableEnded) closed();
    }
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    socket.on("readable", read).once("close", closed);
    read();
  });
}

async function adbRequest(socket: Socket, message: string, signal: AbortSignal) {
  socket.write(Buffer.byteLength(message).toString(16).padStart(4, "0") + message);
  if ((await readBytes(socket, 4, signal)).toString("ascii") !== "OKAY") throw Error("ADB request refused");
}

function adbSocket(signal: AbortSignal, connectSignal?: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (connectSignal?.aborted) {
      reject(connectSignal.reason);
      return;
    }
    const socket = createConnection({ host: loopback, port: adbPort, signal });
    const onConnectAbort = () => {
      socket.destroy();
      reject(connectSignal?.reason);
    };
    connectSignal?.addEventListener("abort", onConnectAbort, { once: true });
    // Retain the listener after the handshake so broken pipes stay local.
    socket.on("error", error => {
      connectSignal?.removeEventListener("abort", onConnectAbort);
      reject(error);
    });
    socket.once("connect", () => {
      connectSignal?.removeEventListener("abort", onConnectAbort);
      resolve(socket);
    });
  });
}

export const supportsUsb = () => process.platform === "win32";

async function adbExecutable() {
  const sdk = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT,
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Android", "Sdk")];
  const dirs = [...(process.env.PATH ?? "").split(delimiter), ...sdk.map(dir => dir && join(dir, "platform-tools"))];
  for (const dir of dirs) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, "adb.exe");
    if ((await stat(candidate).catch(() => null))?.isFile()) return candidate;
  }
  throw new UsbIssue("usb-setup");
}

async function trackDevices(signal: AbortSignal) {
  if (!supportsUsb()) throw new UsbIssue("usb-setup");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(7000)]);
  let socket: Socket | undefined;
  try {
    socket = await adbSocket(signal, deadline).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNREFUSED") throw error;
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME|APPDATA|LOCALAPPDATA|PROGRAMDATA)$/i.test(key))) as NodeJS.ProcessEnv;
      await exec(await adbExecutable(), ["-H", loopback, "-P", String(adbPort), "start-server"], {
        windowsHide: true, signal: deadline, maxBuffer: 4096, env,
      });
      return adbSocket(signal, deadline);
    });
    await adbRequest(socket, "host:track-devices-proto-text", deadline);
    const prefix = (await readBytes(socket, 4, deadline)).toString("ascii");
    if (!/^[0-9a-f]{4}$/i.test(prefix)) throw Error("Invalid ADB frame");
    const size = Number.parseInt(prefix, 16);
    const devices = size ? parseUsbDevices((await readBytes(socket, size, deadline)).toString("utf8")) : [];
    return { socket, devices };
  } catch {
    socket?.destroy();
    signal.throwIfAborted();
    throw new UsbIssue("usb-setup");
  }
}

export async function listUsbDevices(signal: AbortSignal): Promise<UsbDevice[]> {
  const { socket, devices } = await trackDevices(signal);
  socket.destroy();
  return devices.map(({ device, model }) => ({ device, model }));
}

// Single-use loopback listener owned by this SSH invocation. No adb forward,
// Wi-Fi lookup, port reuse, or separate packaged executable is needed.
export async function withUsbTunnel<T>(binding: UsbBinding, signal: AbortSignal | undefined, run: (port: number) => Promise<T>) {
  if (!validUsbBinding(binding)) throw new UsbIssue("usb-device");
  const stop = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const tracker = await trackDevices(lifetime);
  let adb: Socket | undefined, peer: Socket | undefined;
  const listener = createServer(socket => {
    if (peer || !adb || adb.destroyed || lifetime.aborted) { socket.destroy(); return; }
    peer = socket;
    listener.close();
    // Use resume after exact reads so a coalesced SSH banner is not lost.
    socket.once("error", () => adb?.destroy());
    socket.once("close", () => adb?.destroy());
    adb.once("close", () => socket.end());
    adb.pipe(socket);
    adb.resume();
    socket.pipe(adb);
  });
  try {
    const selected = tracker.devices.find(row => row.device === binding.device);
    if (!selected) throw new UsbIssue("usb-device");
    const handshake = new AbortController();
    const deadline = AbortSignal.any([lifetime, handshake.signal, AbortSignal.timeout(8000)]);
    // If the ADB server restarts, transport IDs may repeat. Keep the tracker
    // socket alive until this connection has selected its exact transport.
    const lostTracker = () => handshake.abort();
    tracker.socket.once("close", lostTracker);
    try {
      adb = await adbSocket(lifetime, deadline);
      await adbRequest(adb, `host:transport-id:${selected.id}`, deadline);
      await adbRequest(adb, `tcp:${binding.port}`, deadline); // adbd opens device loopback
      deadline.throwIfAborted();
      if (tracker.socket.destroyed || adb.destroyed) throw Error("ADB disconnected");
    } catch {
      lifetime.throwIfAborted();
      throw new UsbIssue("usb-device");
    } finally {
      tracker.socket.off("close", lostTracker).destroy();
    }
    lifetime.throwIfAborted();
    const listening = once(listener, "listening", { signal: lifetime });
    listener.listen({ host: loopback, port: 0, signal: lifetime });
    await listening;
    lifetime.throwIfAborted();
    return await run((listener.address() as { port: number }).port);
  } finally {
    stop.abort();
    listener.close();
    tracker.socket.destroy();
    peer?.destroy();
    adb?.destroy();
  }
}
