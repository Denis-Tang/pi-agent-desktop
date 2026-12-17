// Sent on stdin from the desktop, under an exclusive installation lock.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const root = join(homedir(), '.pi-worker');
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'ignore', timeout: 210000 });
function installGh() {
  try { run('gh', ['--version']); return true; } catch { /* optional private install */ }
  const version = '2.108.0';
  const arch = { arm64: 'arm64', x64: 'amd64' }[process.arch];
  const digest = {
    arm64: '46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02',
    amd64: '09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e',
  }[arch];
  if (!digest) return false;
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const target = join(bin, 'gh');
  if (existsSync(target)) return true;
  const temp = mkdtempSync(join(root, '.gh-'));
  try {
    const name = `gh_${version}_linux_${arch}`;
    const url = `https://github.com/cli/cli/releases/download/v${version}/${name}.tar.gz`;
    run('curl', ['-q', '--proto', '=https', '-fsSL', '--max-time', '45', '-o', 'gh.tgz', url], temp);
    const sum = execFileSync('sha256sum', ['gh.tgz'], { cwd: temp, encoding: 'utf8' });
    if (sum.split(' ')[0] !== digest) return false;
    run('tar', ['-xzf', 'gh.tgz', `${name}/bin/gh`], temp);
    renameSync(join(temp, name, 'bin', 'gh'), target);
    return true;
  } catch { return false; }
  finally { rmSync(temp, { recursive: true, force: true }); }
}

export function install(files) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (process.platform !== 'linux' || major < 22 || major === 22 && minor < 19) throw Error('Linux and Node >=22.19 required');
  run('git', ['--version']);
  const deps = createHash('sha256').update(files['package-lock.json']).digest('hex');
  // Node resolves symlinked packages by their real paths. Preserve the
  // node_modules basename so hoisted imports still resolve from every package.
  const cache = join(root, `sdk-${deps}`);
  const modules = join(cache, 'node_modules');
  const release = join(root, createHash('sha256').update('v2').update(JSON.stringify(files)).digest('hex'));
  const temp = mkdtempSync(join(root, '.install-'));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(temp, name), content);
    if (!existsSync(modules)) {
      run('npm', ['ci', '--ignore-scripts', '--no-fund', '--no-audit', '--fetch-retries=1'], temp);
      mkdirSync(cache, { recursive: true });
      renameSync(join(temp, 'node_modules'), modules);
    }
    symlinkSync(modules, join(temp, 'node_modules'));
    run(process.execPath, ['--input-type=module', '-e', 'await import("@earendil-works/pi-coding-agent")'], temp);
    for (const name of Object.keys(files).filter(name => name.endsWith('.mjs'))) run(process.execPath, ['--check', name], temp);
    if (!existsSync(release)) renameSync(temp, release);
    const next = join(root, `.current-${randomUUID()}`);
    symlinkSync(release, next);
    renameSync(next, join(root, 'current'));
    installGh();
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
