// Explicit opt-in only. Runs the generated POSIX tool commands in one new
// temporary directory on honor-dev. No repo, controller state or model needed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createJiti } from "jiti";

if (process.argv[2] !== "--honor-dev") throw new Error("Run with --honor-dev to test on the paired Debian node");
const { createCloudTools } = await createJiti(import.meta.url).import("../lib/cloud-tools.ts");
const driver = `import json, os, sys, subprocess, tempfile
with tempfile.TemporaryDirectory(prefix='pi-cloud-smoke-') as d:
    os.mkdir(d+'/repo')
    for line in sys.stdin:
        p = subprocess.run(['/bin/sh'], input=json.loads(line), capture_output=True,
                           cwd=d+'/repo', timeout=15, encoding='utf8')
        print(json.dumps(dict(exitCode=p.returncode, stdout=p.stdout, stderr=p.stderr)), flush=True)
`;
const source = Buffer.from(driver).toString("base64");
const ssh = spawn("ssh", ["-T", "-oBatchMode=yes", "-oConnectTimeout=5", "honor-dev",
  `python3 -IBS -c "import base64;exec(base64.b64decode('${source}'))"`],
{ stdio: ["pipe", "pipe", "inherit"], timeout: 60000 });
const done = once(ssh, "close");
const lines = createInterface({ input: ssh.stdout })[Symbol.asyncIterator]();
const tools = createCloudTools("0123456789abcdef", async (_id, command) => {
  ssh.stdin.write(JSON.stringify(command) + "\n");
  const reply = await lines.next();
  assert.ok(!reply.done, "remote driver stopped");
  return JSON.parse(reply.value);
});
async function run(name, args) {
  const result = await tools.find(t => t.name === name).execute("smoke", args);
  return result.content[0].text;
}
try {
  const path = "src/验证.py";
  await run("write", { path, content: "print(2 + 2)\n" });
  assert.equal(await run("read", { path }), "print(2 + 2)\n");
  await run("edit", { path, edits: [{ oldText: "2 + 2", newText: "6 * 7" }] });
  assert.match(await run("ls", { path: "src" }), /验证.py/);
  assert.match(await run("find", { pattern: "**/*.py" }), /src\/验证.py/);
  assert.match(await run("grep", { pattern: "print", literal: true }), /6 \* 7/);
  assert.equal((await run("bash", { command: "python3 src/验证.py" })).trim(), "42");
  await run("bash", { command: "printf sentinel > ../outside; ln -s ../outside link; ln ../outside hard" });
  for (const name of ["link", "hard"]) {
    await assert.rejects(run("read", { path: name }), /regular file/);
    await assert.rejects(run("write", { path: name, content: "changed" }), /regular file/);
  }
  assert.equal((await run("bash", { command: "cat ../outside" })).trim(), "sentinel");
} finally {
  ssh.stdin.end();
  assert.equal((await done)[0], 0);
}
console.log("PASS: 7 remote tools, UTF-8, edit and execute, link confinement on honor-dev (temporary fixture, not the worker)");
