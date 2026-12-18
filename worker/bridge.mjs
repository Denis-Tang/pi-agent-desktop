// Optional for SSH accounts whose session manager kills even setsid children
// (e.g. one PRoot per SSH login). Start --serve from the persistent host.
import { createConnection, createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { unlinkSync } from 'node:fs';

export function pipeRpc(stream, child) {
  let done = false;
  child.once('exit', () => { done = true; });
  function disconnect() {
    if (done) return;
    done = true;
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill();
  }
  stream.once('error', disconnect);
  stream.once('close', () => { if (!stream.writableFinished) disconnect(); });
  child.on('error', () => stream.destroy());
  child.stdin.on('error', () => stream.destroy());
  stream.pipe(child.stdin);
  child.stdout.pipe(stream);
}

function main() {
  process.umask(0o077);
  const root = join(homedir(), '.pi-worker');
  const socket = join(root, 'rpc.sock');
  if (process.argv[2] !== '--serve') {
    const stream = createConnection(socket);
    stream.on('error', () => { process.exitCode = 1; });
    process.stdin.pipe(stream).pipe(process.stdout);
    return;
  }
  // The launcher holds bridge.lock for this process lifetime.
  try { unlinkSync(socket); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  createServer({ allowHalfOpen: true }, stream => {
    const child = spawn(process.execPath, [join(root, 'current/main.mjs')], {
      cwd: root, stdio: ['pipe', 'pipe', 'ignore'],
    });
    pipeRpc(stream, child);
  }).listen(socket);
}

if (import.meta.main) main();
