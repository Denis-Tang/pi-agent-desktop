import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, link, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const subject = new URL("./cloud-tools.ts", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === subject && specifier === "./cloud-task") {
      return { url: "data:text/javascript,export function execCloudTask(){throw new Error('Unexpected cloud connection')}", shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { createCloudTools } = await import(subject).finally(() => hook.deregister());
const task = "0123456789abcdef";
const names = ["bash", "read", "write", "edit", "ls", "find", "grep"];
const ok = "pi-cloud-file:ok\n";
const response = (stdout = "", stderr = "", exitCode = 0) => ({ stdout, stderr, exitCode });

function tools(executor) {
  const definitions = createCloudTools(task, executor);
  const lookup = new Map(definitions.map(tool => [tool.name, tool]));
  return { definitions, async call(name, params, signal) {
    const result = await lookup.get(name).execute("test-call", params, signal, undefined, {
      get cwd() { throw new Error("Cloud tools must not read the session cwd"); },
    });
    return result.content[0].text;
  } };
}

function pythonScript(command) {
  const match = /^PATH=\/usr\/local\/bin:\/usr\/bin:\/bin exec python3 -IBS - <<'PI_CLOUD_FILE_PY'\n([\s\S]+)\nPI_CLOUD_FILE_PY\n$/.exec(command);
  assert.ok(match, "use the worker's POSIX sh to run only the generated Python program");
  return match[1];
}

function payload(command) {
  const match = /base64\.b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(pythonScript(command));
  assert.ok(match);
  return JSON.parse(Buffer.from(match[1], "base64").toString("utf8"));
}

test("the seven SDK tools send commands only to their bound task and preserve abort signals", async () => {
  const signal = new AbortController().signal;
  const sent = [];
  const { definitions, call } = tools(async (id, command, abort) => {
    assert.equal(id, task);
    assert.equal(abort, signal);
    sent.push(command);
    return sent.length === 1 ? response("stdout\n", "stderr") : response(ok + "file result");
  });
  assert.deepEqual(definitions.map(tool => tool.name), names);
  // worker.py holds an exclusive task lock even for a read-only exec.
  assert.ok(definitions.every(tool => tool.executionMode === "sequential"));
  assert.equal(await call("bash", { command: "printf '%s\\n' hello" }, signal), "stdout\nstderr");
  assert.equal(sent[0], "printf '%s\\n' hello");
  const cases = [
    ["read", { path: "./src//main.py", offset: 3, limit: 2 }, { path: "src/main.py", offset: 3, limit: 2 }],
    ["write", { path: "dir/圣'\nPI_CLOUD_FILE_PY", content: "$(unexpected)\r\n\0\"😺" }],
    ["edit", { path: "x", edits: [{ oldText: "before", newText: "after" }] }],
    ["ls", {}, { path: ".", limit: 500 }],
    ["find", { pattern: "src/**/*.py" }, { path: ".", pattern: "src/**/*.py", limit: 1000 }],
    ["grep", { pattern: "A+B", literal: true, ignoreCase: true, context: 2, glob: "*.py", limit: 7 }],
  ];
  for (const [op, params, normalized] of cases) {
    assert.equal(await call(op, params, signal), "file result");
    const actual = payload(sent.at(-1));
    assert.deepEqual(actual, { ...params, ...normalized, ...(op === "grep" ? { path: "." } : {}), op });
  }
  assert.equal(sent.length, names.length);
});

test("file tools reject all non-relative paths before reaching the executor", async () => {
  const { call } = tools(() => assert.fail("Invalid paths must not be sent"));
  for (const op of names.slice(1)) {
    for (const path of ["", "/etc/passwd", "//host/share", "../outside", "dir/../x", "C:/foo", "./C:foo", "\\foo", "a\\b", "a\0b"]) {
      await assert.rejects(call(op, { path }), /relative POSIX path/);
    }
  }
  await assert.rejects(call("write", { path: ".", content: "test" }), /relative POSIX path/);
});

test("command length, byte-safe output, exit codes and transport errors stay bounded", async () => {
  const invalid = tools(() => assert.fail("Invalid commands must not be sent"));
  for (const command of [" \n", "foo\0bar", "界".repeat(34_000)]) {
    await assert.rejects(invalid.call("bash", { command }), /100,000 UTF-8 bytes/);
  }
  await assert.rejects(invalid.call("write", { path: "large", content: "a".repeat(100_000) }), /100,000 UTF-8 bytes/);
  const large = tools(async () => response("A" + "😺".repeat(20_000)));
  const clipped = await large.call("bash", { command: "large" });
  assert.match(clipped, /\[Output truncated\]$/);
  assert.doesNotMatch(clipped, /\uFFFD/);
  assert.ok(Buffer.byteLength(clipped) < 65_536);
  const failed = tools(async () => response("partial\n", "remote stderr", 17));
  await assert.rejects(failed.call("bash", { command: "false" }), /code 17\npartial\nremote stderr/);
  const fileFailed = tools(async () => response("pi-cloud-file:error\nNo such file or directory", "", 1));
  await assert.rejects(fileFailed.call("read", { path: "missing" }), /No such file or directory/);
  const incomplete = tools(async () => response("unframed response"));
  await assert.rejects(incomplete.call("write", { path: "x", content: "x" }), /did not complete/);
  const broken = tools(async () => { throw new Error("spawn D:/host/private-cwd failed"); });
  await assert.rejects(broken.call("ls", {}), { message: "Could not execute the command in the Debian task. Check the task status before retrying." });
});

test("abort is forwarded, pre-aborted actions do not execute, and bash timeouts add a signal", async () => {
  const controller = new AbortController();
  const pending = tools(async (_task, _command, signal) => {
    assert.equal(signal, controller.signal);
    controller.abort();
    return response(ok);
  });
  await assert.rejects(pending.call("ls", {}, controller.signal), { name: "AbortError" });
  const unused = tools(() => assert.fail("Already-aborted requests must not execute"));
  await assert.rejects(unused.call("bash", { command: "echo hello" }, controller.signal), { name: "AbortError" });
  const caller = new AbortController();
  const deadline = tools(async (_task, _command, signal) => {
    assert.ok(signal instanceof AbortSignal);
    assert.notEqual(signal, caller.signal);
    caller.abort();
    assert.ok(signal.aborted);
    return response();
  });
  await assert.rejects(deadline.call("bash", { command: "sleep 180", timeout: 1 }, caller.signal), { name: "AbortError" });
});

const python = process.platform === "win32" ? "python" : "python3";
const pythonAvailable = spawnSync(python, ["-IB", "-c", "pass"]).status === 0;

test("the wrapped Python program compiles without a phone or shell", { skip: !pythonAvailable }, async () => {
  const { call } = tools(async (_task, command) => {
    const compiled = spawnSync(python, ["-IB", "-c", "import sys; compile(sys.stdin.buffer.read(), '<cloud tool>', 'exec')"], {
      input: pythonScript(command), encoding: "utf8",
    });
    assert.equal(compiled.status, 0, compiled.stderr);
    return response(ok + "compiled");
  });
  assert.equal(await call("ls", {}), "compiled");
});

test("Python read, edit and glob logic handle pagination, original offsets and recursive paths", { skip: !pythonAvailable }, async () => {
  let script;
  const { call } = tools(async (_task, command) => {
    script = pythonScript(command);
    return response(ok);
  });
  await call("ls", {});
  // The portable algorithms below do not open files; supply inert values for
  // the Linux-only flags so they can be tested on Windows as well.
  const flags = "import os\nfor flag in ('O_DIRECTORY', 'O_NOFOLLOW', 'O_NONBLOCK'):\n    if not hasattr(os, flag): setattr(os, flag, 0)\n";
  const body = script.split("\ntry:\n    result = run(")[0];
  const result = spawnSync(python, ["-IBS", "-"], {
    encoding: "utf8",
    input: flags + body + String.raw`
from io import BytesIO
assert read_text(BytesIO(b'first\r\n\r\nthird'), 1, 2) == 'first\r\n\r\n[More lines; continue with offset=3]'
assert read_text(BytesIO(b'first\r\nsecond'), 2, 1) == 'second'
assert 'offset=2' in read_text(BytesIO(b'x' * (OUTPUT_BYTES + 1) + b'\nend'), 1, 2)
assert read_text(BytesIO(b'x' * (OUTPUT_BYTES + 1) + b'\nend'), 2, 1) == 'end'
assert edit_bytes(b'left right', [{'oldText': 'left', 'newText': 'right'}, {'oldText': 'right', 'newText': 'left'}]) == b'right left'
try:
    edit_bytes(b'banana', [{'oldText': 'ana', 'newText': 'x'}])
except ValueError:
    pass
else:
    raise AssertionError('overlapping occurrences must not count as a unique match')
assert glob_matches('src/**/*.txt', 'src/top.txt')
assert glob_matches('src/**/*.txt', 'src/deep/nested.txt')
assert not glob_matches('src/*.txt', 'src/deep/nested.txt')
assert glob_matches('*.txt', 'src/deep/nested.txt')
`,
  });
  assert.equal(result.status, 0, result.stderr);
});

// A local temporary fixture is the test double for the remote filesystem. This
// never invokes sh, SSH, the controller, or the user's project files.
test("file operations and link confinement on a POSIX task fixture", {
  skip: process.platform !== "linux" ? "The worker uses Linux directory descriptors" : !pythonAvailable,
}, async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "pi-cloud-tools-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const cwd = join(fixture, "repo");
  await mkdir(cwd);
  const { call } = tools(async (_task, command) => {
    const result = spawnSync(python, ["-IBS", "-"], { cwd, input: pythonScript(command), encoding: "utf8" });
    assert.equal(result.stderr, "");
    assert.ok(Buffer.byteLength(result.stdout) < 65_536);
    return response(result.stdout, result.stderr, result.status);
  });
  const path = "src/中文'.txt";
  assert.equal(await call("write", { path, content: "left\r\nright\r\n" }), `Wrote ${path}`);
  assert.equal(await call("read", { path, limit: 1 }), "left\r\n[More lines; continue with offset=2]");
  assert.equal(await call("read", { path, offset: 2 }), "right\r\n");
  await call("edit", { path, edits: [{ oldText: "left", newText: "right" }, { oldText: "right", newText: "left" }] });
  assert.equal(await readFile(join(cwd, path), "utf8"), "right\r\nleft\r\n");
  await assert.rejects(call("edit", { path, edits: [{ oldText: "right", newText: "changed" }, { oldText: "ight", newText: "!" }] }), /overlap/);
  await assert.rejects(call("edit", { path, edits: [{ oldText: "right", newText: "changed" }, { oldText: "missing", newText: "!" }] }), /not found/);
  assert.equal(await readFile(join(cwd, path), "utf8"), "right\r\nleft\r\n");
  await call("write", { path: "src/nested/main.txt", content: "Left\ncontext\n" });
  await call("write", { path: "src/no.py", content: "left\n" });
  await call("write", { path: ".git/internal.txt", content: "left\n" });
  assert.equal(await call("find", { pattern: "src/**/*.txt" }), `src/nested/main.txt\n${path}\n`);
  assert.equal(await call("ls", { path: "src", limit: 1 }), "nested/\n[Entry limit reached]");
  assert.equal(await call("grep", { pattern: "left", literal: true, ignoreCase: true, context: 1, path: "src", glob: "**/*.txt" }),
    `src/nested/main.txt:1:Left\nsrc/nested/main.txt-2-context\n${path}-1-right\n${path}:2:left\n`);
  await assert.rejects(call("grep", { pattern: "[" }), /unterminated/);

  const outside = join(fixture, "outside.txt");
  await writeFile(outside, "sentinel\n");
  await symlink(outside, join(cwd, "link.txt"));
  await symlink(fixture, join(cwd, "external"));
  await link(outside, join(cwd, "hard.txt"));
  for (const path of ["link.txt", "hard.txt", "external/outside.txt"]) {
    await assert.rejects(call("read", { path }), /regular file|directory/);
    await assert.rejects(call("write", { path, content: "changed" }), /regular file|directory/);
    await assert.rejects(call("edit", { path, edits: [{ oldText: "sentinel", newText: "changed" }] }), /regular file|directory/);
    await assert.rejects(call("grep", { path, pattern: "sentinel" }), /regular file|directory/);
  }
  await assert.rejects(call("ls", { path: "external" }), /directory/);
  await assert.rejects(call("find", { path: "external", pattern: "*.txt" }), /directory/);
  assert.equal(await call("grep", { pattern: "sentinel" }), "No matches found");
  assert.equal(await readFile(outside, "utf8"), "sentinel\n");

  await writeFile(join(cwd, "big.txt"), "界".repeat(20_000) + "\n" + "z".repeat(10_000));
  const page = await call("read", { path: "big.txt" });
  assert.match(page, /\[More lines; continue with offset=2\]$/);
  assert.equal(await call("read", { path: "big.txt", offset: 2 }), "z".repeat(10_000));
});
