import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { parseArgs, pipeName, request } from "./desktop-debug.mjs";

test("pipe name matches the Rust server for a non-ASCII username", () => {
  assert.equal(pipeName("用户"), "\\\\.\\pipe\\pi-agent-desktop-debug-1be4cbb9");
});

test("only state and capture with one local PNG path are valid", () => {
  assert.deepEqual(parseArgs(["state"]), { cmd: "state" });
  assert.deepEqual(parseArgs(["capture", "真实 窗口.png"]), { cmd: "capture", output: "真实 窗口.png" });
  for (const args of [[], ["state", "x"], ["eval"], ["capture"], ["capture", "x.jpg"], ["capture", "x.png", "region"]]) {
    assert.throws(() => parseArgs(args), /Usage/);
  }
});

test("only cmd goes over the pipe and a split UTF-8 response is read as one line", async (t) => {
  const data = Buffer.from('{"ui":{"language":"繁中"}}\n');
  const split = data.indexOf("繁") + 1;
  let sent;
  t.mock.method(net, "createConnection", () => ({
    write(value) { sent = value; },
    async *[Symbol.asyncIterator]() {
      yield data.subarray(0, split);
      yield data.subarray(split);
    },
    destroy() {},
  }));
  assert.deepEqual(await request("state"), { ui: { language: "繁中" } });
  assert.equal(sent, '{"cmd":"state"}\n');
  await request(parseArgs(["capture", "private.png"]).cmd);
  assert.equal(sent, '{"cmd":"capture"}\n');
});

test("missing pipe points to both startup and the General setting", async (t) => {
  t.mock.method(net, "createConnection", () => ({
    write() {},
    async *[Symbol.asyncIterator]() {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
    destroy() {},
  }));
  await assert.rejects(request("state"), /启动 Pi 桌面端.*设置 › 常规.*允许本机 Agent/);
});
