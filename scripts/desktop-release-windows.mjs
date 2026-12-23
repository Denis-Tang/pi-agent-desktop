// Signed Windows release build for this fork's in-app updater.
//
//   npm run desktop:release -- [--key <private key>] [--notes-file <md>] [--skip-prepare | --skip-build]
//
// The fork's release path (see FORK.md): upstream releases from GitHub Actions,
// this fork builds its Windows installer locally. The script embeds the
// updater public key, signs the NSIS installer with the matching private key,
// checks that signature against the public key exactly as the app will, and
// stages the three files a GitHub Release needs (installer, `.sig`,
// `latest.json`) in `src-tauri/target/release-upload/desktop-v<version>/`.
// It never uploads anything; the `gh release create` line it prints does that.
//
// Key: `--key`, else PI_AGENT_DESKTOP_UPDATER_KEY, else
// ~/.tauri/pi-agent-desktop.key, with its public key next to it as `<key>.pub`.
// A password, if the key has one, comes from TAURI_SIGNING_PRIVATE_KEY_PASSWORD.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { validateUpdaterPublicKey } from "./configure-updater-public-key.mjs";
import {
  compareVersions,
  createComponentManifest,
  desktopReleaseTag,
  readLocalComponentVersions,
  readLocalDesktopVersionFiles,
  rootDir,
} from "./release-components.mjs";
import {
  buildWindowsUpdaterManifest,
  repositoryFromUpdaterEndpoint,
  verifyUpdaterSignature,
  windowsInstallerAssetName,
} from "./updater-signature.mjs";

function fail(message) {
  console.error(`desktop:release: ${message}`);
  process.exit(1);
}

function option(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) fail(`${name} needs a value`);
  return value;
}

function run(command, args, env) {
  console.log(`\n> ${command} ${args.join(" ")}`);
  // npm/npx are .cmd shims on Windows, which spawn only runs through a shell.
  // cmd.exe joins the arguments and parses them again; quote any argument it
  // would split or treat as an operator (`D:\R&D\pi` is a valid checkout).
  const shellArgs = args.map((arg) => (/[\s"&|<>^()%!]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg));
  const result = spawnSync(command, process.platform === "win32" ? shellArgs : args, {
    cwd: rootDir,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) fail(`${command} ${args[0] ?? ""} exited with ${result.status ?? result.signal}`);
}

if (process.platform !== "win32") fail("this script builds the Windows x64 installer and must run on Windows");

const skipBuild = process.argv.includes("--skip-build");
// Reuse the staged src-tauri/resources from an earlier run; still bundles and signs.
const skipPrepare = process.argv.includes("--skip-prepare");
const keyPath = resolve(
  option("--key") ?? process.env.PI_AGENT_DESKTOP_UPDATER_KEY ?? join(homedir(), ".tauri", "pi-agent-desktop.key"),
);
const notesFile = option("--notes-file");

const tauriConfig = JSON.parse(await readFile(join(rootDir, "src-tauri", "tauri.conf.json"), "utf8"));
const { desktopPackage: { version } } = await readLocalDesktopVersionFiles();
const repository = repositoryFromUpdaterEndpoint(tauriConfig.plugins?.updater?.endpoints?.[0]);
const productName = tauriConfig.productName;
const tag = desktopReleaseTag(version);

// GitHub Latest went back to 0.9.1 after 1.0.2. Neither line may be stranded,
// even in a shallow checkout without historical tags.
const tags = spawnSync("git", ["tag", "--list", "desktop-v*"], { cwd: rootDir, encoding: "utf8" });
if (tags.status !== 0) fail("cannot check previous desktop release tags");
let highest = "1.0.2";
for (const match of tags.stdout.matchAll(/^desktop-v(\d+\.\d+\.\d+)$/gm)) {
  if (compareVersions(match[1], highest) > 0) highest = match[1];
}
if (compareVersions(version, highest) <= 0) {
  fail(`choose a version newer than ${highest} with node scripts/bump-pi-agent-desktop-version.mjs <version> first`);
}

if (!existsSync(keyPath)) fail(`updater private key not found: ${keyPath}`);
if (!existsSync(`${keyPath}.pub`)) fail(`updater public key not found: ${keyPath}.pub`);
let publicKey;
try {
  publicKey = validateUpdaterPublicKey(await readFile(`${keyPath}.pub`, "utf8"));
} catch (error) {
  fail(`${keyPath}.pub: ${error.message}`);
}
const notes = notesFile ? (await readFile(resolve(notesFile), "utf8")).trim() : "";

const nsisDir = join(rootDir, "src-tauri", "target", "release", "bundle", "nsis");
const installer = join(nsisDir, `${productName}_${version}_x64-setup.exe`);
const buildStarted = Date.now();

// The shell refuses to start a server payload whose staged desktop package file
// differs from the one it was compiled from, or that lacks the files it needs
// (lib.rs payload_problems / PAYLOAD_REQUIRED_FILES). With --skip-prepare a
// payload staged before a version bump would ship and fail on every launch,
// so check here, before bundling, with the same rules.
const payloadRequiredFiles = [
  "desktop-server.cjs",
  "server.js",
  "node_modules/next/package.json",
  "node_modules/next/dist/server/next.js",
  "node_modules/next/dist/server/lib/start-server.js",
];
async function assertStagedPayloadMatches() {
  const resources = join(rootDir, "src-tauri", "resources");
  const server = join(resources, "server");
  const source = JSON.parse(await readFile(join(rootDir, "src-tauri", "pi-agent-desktop-package.json"), "utf8"));
  const stagedPath = join(server, "src-tauri", "pi-agent-desktop-package.json");
  let staged;
  try {
    staged = JSON.parse(await readFile(stagedPath, "utf8"));
  } catch (error) {
    fail(`staged payload has no readable ${stagedPath} (${error.code ?? error.message}); run without --skip-prepare`);
  }
  if (staged.version !== source.version) {
    fail(`staged payload is Pi Agent ${staged.version}, the source is ${source.version}; run without --skip-prepare`);
  }
  const missing = payloadRequiredFiles.filter((file) => !existsSync(join(server, file)));
  if (missing.length) fail(`staged payload is missing ${missing.join(", ")}; run without --skip-prepare`);
  const expectedManifest = createComponentManifest(await readLocalComponentVersions());
  const manifestPath = join(resources, "component-versions.json");
  let actualManifest;
  try {
    actualManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    fail(`component manifest is unreadable (${manifestPath}: ${error.code ?? error.message}); run npm run release:manifest`);
  }
  if (JSON.stringify(actualManifest) !== JSON.stringify(expectedManifest)) {
    fail("src-tauri/resources/component-versions.json does not match the bundled package versions; run npm run release:manifest");
  }
}

function toAsciiLowerByte(byte) {
  return byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte;
}

function containsAsciiCaseInsensitive(haystack, lowerNeedle) {
  const len = lowerNeedle.length;
  if (len === 0) return true;
  if (haystack.length < len) return false;
  const first = lowerNeedle[0];
  const limit = haystack.length - len;
  outer: for (let i = 0; i <= limit; i++) {
    if (toAsciiLowerByte(haystack[i]) !== first) continue;
    for (let j = 1; j < len; j++) {
      if (toAsciiLowerByte(haystack[i + j]) !== lowerNeedle[j]) continue outer;
    }
    return true;
  }
  return false;
}

function homePathNeedles(home) {
  // As written, with forward slashes (traces), and JSON-escaped (`C:\\Users\\x`),
  // matched ASCII-case-insensitively so drive-letter casing (`c:\` vs `C:\`) cannot slip through.
  return [...new Set([home, home.replace(/\\/g, "/"), home.replace(/\\/g, "\\\\")])]
    .map((needle) => Buffer.from(needle.toLowerCase(), "utf8"));
}

// Next's `*.nft.json` build traces are not read at runtime (1.0.x shipped
// none), but they list every file the tracer looked at, which on a desktop
// includes paths under the builder's home directory. Drop them, then refuse
// to bundle anything that still names that directory.
async function scrubStagedPayload() {
  const resources = join(rootDir, "src-tauri", "resources");
  const home = homedir();
  const needles = homePathNeedles(home);
  let removed = 0;
  const leaks = [];
  for (const entry of await readdir(resources, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if (entry.name.endsWith(".nft.json")) {
      await rm(path);
      removed += 1;
      continue;
    }
    const bytes = await readFile(path);
    if (needles.some((needle) => containsAsciiCaseInsensitive(bytes, needle))) leaks.push(path);
  }
  console.log(`\nRemoved ${removed} build trace(s) from the staged payload.`);
  if (leaks.length) fail(`staged payload names ${home}:\n  ${leaks.slice(0, 20).join("\n  ")}`);
}

if (!skipBuild) {
  // Upstream builds in CI. On a Windows desktop the webpack build worker runs
  // out of its default ~4 GB heap, and @vercel/nft dies with EPERM on files
  // locked by running OS components; raise the heap and load the EPERM shim
  // for this step only, without touching upstream's prepare-desktop.mjs.
  if (!skipPrepare) {
    run("npm", ["run", "desktop:prepare"], {
      NODE_OPTIONS: [
        process.env.NODE_OPTIONS,
        "--max-old-space-size=12288",
        `--require ${JSON.stringify(join(rootDir, "scripts", "windows-trace-shim.cjs"))}`,
      ].filter(Boolean).join(" "),
    });
    run("npm", ["run", "desktop:verify"]);
  }
  await assertStagedPayloadMatches();
  await scrubStagedPayload();
  // The key reaches Rust at compile time (`option_env!` in src-tauri/src/lib.rs
  // registers the updater plugin) and the bundler through the config override;
  // the private key only through the environment of this one child process.
  const overrideConfig = join(rootDir, "src-tauri", "target", "release-signing.conf.json");
  await mkdir(join(rootDir, "src-tauri", "target"), { recursive: true });
  await writeFile(
    overrideConfig,
    `${JSON.stringify({ bundle: { createUpdaterArtifacts: true }, plugins: { updater: { pubkey: publicKey } } })}\n`,
  );
  try {
    // rustc writes source paths into the binary (panic locations), which put
    // the builder's home directory (`C:\Users\<name>\.cargo\registry\...`)
    // into every released exe. Remap it and the checkout to neutral prefixes.
    // CARGO_ENCODED_RUSTFLAGS (0x1f-separated) survives paths with spaces and
    // replaces RUSTFLAGS, so any flags already set there are carried over.
    const rustflags = [
      ...(process.env.CARGO_ENCODED_RUSTFLAGS
        ? process.env.CARGO_ENCODED_RUSTFLAGS.split("\x1f")
        : (process.env.RUSTFLAGS ?? "").split(/\s+/)).filter(Boolean),
      `--remap-path-prefix=${homedir()}=~`,
      `--remap-path-prefix=${rootDir}=.`,
    ];
    run("npx", ["tauri", "build", "--config", overrideConfig], {
      CARGO_ENCODED_RUSTFLAGS: rustflags.join("\x1f"),
      PI_AGENT_DESKTOP_UPDATER_PUBLIC_KEY: publicKey,
      TAURI_SIGNING_PRIVATE_KEY: (await readFile(keyPath, "utf8")).trim(),
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "",
    });
  } finally {
    await rm(overrideConfig, { force: true });
  }
}

for (const path of [installer, `${installer}.sig`]) {
  if (!existsSync(path)) fail(`build output missing: ${path}`);
  if (!skipBuild && (await stat(path)).mtimeMs < buildStarted) fail(`stale build output: ${path}`);
}

// A valid signature only proves who released the installer, not that the app
// inside can update itself: the key reaches the app at compile time. Check the
// executable the installer was bundled from, so a keyless build (which would
// strand everyone who updates to it) is never staged.
const appExe = join(rootDir, "src-tauri", "target", "release", `${tauriConfig.mainBinaryName ?? "pi-agent-desktop"}.exe`);
if (!existsSync(appExe)) fail(`build output missing: ${appExe}`);
// The bundler patches the exe (bundle type) around makensis, so its mtime is
// no guide to which installer it went into; a full build only requires both to
// be from this run.
if (!skipBuild && (await stat(appExe)).mtimeMs < buildStarted) fail(`stale build output: ${appExe}`);
const appExeBytes = await readFile(appExe);
if (!appExeBytes.includes(Buffer.from(publicKey, "utf8"))) {
  fail(`${appExe} does not embed the updater public key from ${keyPath}.pub; the installed app could not update itself`);
}
if (homePathNeedles(homedir()).some((needle) => containsAsciiCaseInsensitive(appExeBytes, needle))) {
  fail(`${appExe} still contains the builder's home directory; rebuild without --skip-build`);
}

const installerBytes = await readFile(installer);
const signature = (await readFile(`${installer}.sig`, "utf8")).trim();
try {
  verifyUpdaterSignature({
    file: installerBytes,
    signatureText: signature,
    publicKeyText: publicKey,
    expectedVersion: version,
  });
} catch (error) {
  fail(`${installer}.sig: ${error.message}`);
}

const assetName = windowsInstallerAssetName(productName, version);
const manifest = buildWindowsUpdaterManifest({
  version,
  notes,
  pubDate: Date.now(),
  url: `https://github.com/${repository}/releases/download/${tag}/${assetName}`,
  signature,
});

const outDir = join(rootDir, "src-tauri", "target", "release-upload", tag);
await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
await copyFile(installer, join(outDir, assetName));
await writeFile(join(outDir, `${assetName}.sig`), `${signature}\n`);
await writeFile(join(outDir, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

const sha256 = createHash("sha256").update(installerBytes).digest("hex");
console.log(`
Signed ${productName} ${version} for ${repository}; the signature verifies against ${keyPath}.pub.
Staged in ${outDir}:
  ${assetName}  ${installerBytes.length} bytes  sha256 ${sha256}
  ${assetName}.sig
  latest.json

Publish (makes it the Latest release, which the in-app updater reads; one line, any shell):
  gh release create ${tag} -R ${repository} --target <commit> --title "${productName} Desktop ${version}" --notes-file <notes.md> --latest "${join(outDir, assetName)}" "${join(outDir, `${assetName}.sig`)}" "${join(outDir, "latest.json")}"`);
