import { writeFile } from "node:fs/promises";
import net from "node:net";
import { userInfo } from "node:os";

export function parseArgs(args) {
  const [cmd, output] = args;
  if (cmd === "state" && args.length === 1) return { cmd };
  if (cmd === "capture" && args.length === 2 && /\.png$/i.test(output)) return { cmd, output };
  throw new Error("Usage: node scripts/desktop-debug.mjs state | capture <output.png>");
}

// FNV-1a over UTF-8, as in desktop_debug/pipe.rs. Access is checked by SID.
export function pipeName(username = userInfo().username) {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(username)) hash = Math.imul(hash ^ byte, 0x01000193);
  return `\\\\.\\pipe\\pi-agent-desktop-debug-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export async function request(cmd) {
  const socket = net.createConnection(pipeName());
  const chunks = [];
  const timer = setTimeout(() => socket.destroy(new Error("等待 Pi 桌面端响应超时。")), 20_000);
  try {
    socket.write(JSON.stringify({ cmd }) + "\n");
    for await (const chunk of socket) {
      const end = chunk.indexOf(10);
      if (end < 0) {
        chunks.push(chunk);
        continue;
      }
      chunks.push(chunk.subarray(0, end));
      try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        throw new Error("Pi 桌面端返回的 JSON 无效。");
      }
    }
    throw new Error("Pi 桌面端未返回完整响应。");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ECONNREFUSED") {
      throw new Error("找不到调试管道。请启动 Pi 桌面端，并在「设置 › 常规」打开「允许本机 Agent 截图和读取界面状态」。");
    }
    if (error.code === "EACCES" || error.code === "EPERM") {
      throw new Error("无法访问调试管道。请检查是否使用同一 Windows 账户，以及当前沙箱是否允许访问本机命名管道。");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

async function main() {
  const { cmd, output } = parseArgs(process.argv.slice(2));
  if (process.platform !== "win32") {
    console.log(JSON.stringify({ error: "unsupported" }));
    process.exitCode = 1;
    return;
  }
  const result = await request(cmd);
  if (result.error) throw new Error(result.error);
  if (cmd === "state") {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const png = Buffer.from(result.base64, "base64");
  if (png.length < 24 || !png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
      png.readUInt32BE(16) !== result.width || png.readUInt32BE(20) !== result.height) {
    throw new Error("Pi 桌面端返回的 PNG 无效。");
  }
  await writeFile(output, png);
  console.log(`${output} (${result.width} × ${result.height})`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
