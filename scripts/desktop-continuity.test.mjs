import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createE2EServerEnv } from "./e2e-server-env.mjs";

const tauriDir = new URL("../src-tauri/", import.meta.url);
const readTauri = (file) => readFileSync(new URL(file, tauriDir), "utf8");
const base = JSON.parse(readTauri("tauri.conf.json"));
const windows = JSON.parse(readTauri("tauri.windows.conf.json"));
const cargo = readTauri("Cargo.toml");
const rust = readTauri("src/lib.rs").replace(/^\s*\/\/.*$/gm, "");
const nsis = { ...base.bundle.windows?.nsis, ...windows.bundle.windows?.nsis };

test("Windows Beta uses a separate per-user NSIS identity from Stable", () => {
  const cargoName = cargo.match(/^\[package\]\s+name\s*=\s*"([^"]+)"/m)?.[1];
  const schema = JSON.parse(readFileSync(new URL(import.meta.resolve("@tauri-apps/cli/config.schema.json")), "utf8"));
  assert.equal(base.identifier, "com.abcwyc.pi-agent");
  assert.equal(base.productName, "Pi Agent");
  assert.equal(base.mainBinaryName ?? cargoName, "pi-agent-desktop");
  assert.equal(windows.identifier, "com.denistang.pi-agent-beta");
  assert.equal(windows.productName, "Pi Agent Beta");
  assert.equal(windows.mainBinaryName, "pi-agent-beta");
  assert.deepEqual(windows.bundle.targets, ["nsis"]);
  assert.equal(nsis.installMode ?? schema.definitions.NsisConfig.properties.installMode.default, "currentUser");
});

test("Beta uses its shortcut identity before creating a native window", () => {
  const startup = rust.split("pub fn run() {")[1] ?? "";
  const builderAt = startup.indexOf("tauri::Builder::default()");
  assert.ok(builderAt > 0);
  assert.match(startup.slice(0, builderAt), /if is_beta_desktop\(context\.config\(\)\) \{[\s\S]*context\.config\(\)\.identifier[\s\S]*SetCurrentProcessExplicitAppUserModelID\(id\.as_ptr\(\)\)/);
  const window = readTauri("src/shell/window.rs");
  assert.match(window, /\.title\(&app\.package_info\(\)\.name\)/);
  assert.match(window, /on_document_title_changed[\s\S]*is_beta_desktop\(window\.config\(\)\)[\s\S]*window\.package_info\(\)\.name/);
  assert.match(readTauri("src/shell/platform_tray.rs"), /TrayIconBuilder::with_id\(app\.config\(\)\.identifier\.as_str\(\)\)[\s\S]*\.tooltip\(name\)/);
});

test("Beta cannot register an updater or produce stable updater artifacts", () => {
  // The platform config is a JSON merge patch: null removes the base plugin.
  assert.equal(windows.plugins.updater, null);
  assert.equal(windows.bundle.createUpdaterArtifacts, false);
  assert.deepEqual(windows.app.security.capabilities, ["window-controls", "desktop-dialog"]);
  const permissions = windows.app.security.capabilities.flatMap((name) =>
    JSON.parse(readTauri(`capabilities/${name}.json`)).permissions);
  assert.ok(permissions.includes("core:default"));
  assert.ok(permissions.includes("process:allow-restart"), "Settings can still relaunch Beta");
  assert.ok(permissions.every((permission) => !permission.startsWith("updater:")));
  assert.match(rust, /\.filter\(\|key\| !is_beta_desktop\(app\.config\(\)\) && !key\.is_empty\(\)\)[\s\S]*?tauri_plugin_updater::Builder::new\(\)/);
  assert.ok(rust.includes(`const BETA_APP_IDENTIFIER: &str = "${windows.identifier}";`));
});

test("the signed Windows release command refuses Beta even with --skip-build", { skip: process.platform !== "win32" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-beta-no-signing-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL("./desktop-release-windows.mjs", import.meta.url)),
    "--skip-build", "--key", join(dir, "no-key"),
  ], { encoding: "utf8", timeout: 15_000 });
  assert.equal(result.status, 1, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /builds Windows Beta with updates disabled/);
});

test("a second Windows launch is handed to the primary before other plugins start", () => {
  // Check the native wiring without running the installed app or taking its mutex.
  const startup = rust.split("pub fn run() {")[1] ?? "";
  assert.match(cargo, /^\[target\.'cfg\(windows\)'\.dependencies\][^\[]*^tauri-plugin-single-instance\s*=/m);
  assert.equal(startup.match(/\.plugin\s*\(\s*(\w+)/)?.[1], "tauri_plugin_single_instance");
  assert.match(startup, /#\[cfg\(windows\)\]\s+let builder = builder\.plugin\(tauri_plugin_single_instance::init\(/);
  assert.match(startup, /tauri_plugin_single_instance::init\([^}]*run_on_main_thread\(move \|\| shell::show_main_window\(/);
});

test("Linux claims the lock atomically and exits a secondary before initializing Tauri", () => {
  const claim = rust.match(/^fn ensure_single_instance\([\s\S]*?^}/m)?.[0] ?? "";
  assert.match(claim, /\.create_new\(true\)\.open\(&path\)/);
  assert.match(claim, /if focus_existing_instance\(&path\) \{\s*return false;/);
  const startup = rust.split("pub fn run() {")[1]?.split("tauri::Builder::default()")[0] ?? "";
  assert.match(startup, /#\[cfg\(target_os = "linux"\)\]\s*\{\s*if !ensure_single_instance\(\) \{\s*std::process::exit\(0\);/);
});

test("the registered NSIS hook can remove only the two replaceable payload trees", () => {
  assert.equal(nsis.template, undefined, "use Tauri's installer template");
  assert.equal(nsis.installerHooks, "installer-hooks.nsh");
  // Allowlist the entire executable hook, not just the presence of two safe
  // commands: another command, macro or include could touch the user's data.
  // The hook rejects a stable install directory and probes only its own main
  // executable and bundled node.exe. Both are opened for append, which writes
  // nothing. Either abort must occur before the two deletes.
  const hook = readTauri(nsis.installerHooks);
  assert.doesNotMatch(hook, /\\[ \t]*$/m, "no NSIS line continuations in the allowlisted hook");
  const instructions = hook.split(/\r?\n/)
    .map((line) => line.replace(/\s*;.*$/, "").trim()).filter(Boolean);
  const product = "${PRODUCTNAME}";
  assert.deepEqual(instructions, [
    "!macro NSIS_HOOK_PREINSTALL",
    "Push $R8",
    "Push $R9",
    '!if "${BUNDLEID}" == "com.denistang.pi-agent-beta"',
    String.raw`StrCmp "$INSTDIR" "$LOCALAPPDATA\Pi Agent" pi_stable_target`,
    String.raw`ReadRegStr $R8 HKCU "Software\abcwyc\Pi Agent" ""`,
    'StrCmp "$INSTDIR" "$R8" pi_stable_target',
    String.raw`IfFileExists "$INSTDIR\pi-agent-desktop.exe" pi_stable_target pi_target_ok`,
    "pi_stable_target:",
    "Pop $R9",
    "Pop $R8",
    'Abort "Select a separate folder for ${PRODUCTNAME}. This folder is reserved for the stable Pi Agent."',
    "pi_target_ok:",
    "!endif",
    "StrCpy $R8 0",
    "pi_probe_retry:",
    String.raw`IfFileExists "$INSTDIR\${MAINBINARYNAME}.exe" 0 pi_probe_node`,
    "ClearErrors",
    String.raw`FileOpen $R9 "$INSTDIR\${MAINBINARYNAME}.exe" a`,
    "IfErrors pi_probe_busy",
    "FileClose $R9",
    "pi_probe_node:",
    String.raw`IfFileExists "$INSTDIR\resources\node\node.exe" 0 pi_probe_done`,
    "ClearErrors",
    String.raw`FileOpen $R9 "$INSTDIR\resources\node\node.exe" a`,
    "IfErrors pi_probe_busy",
    "FileClose $R9",
    "Goto pi_probe_done",
    "pi_probe_busy:",
    "IntOp $R8 $R8 + 1",
    "IntCmp $R8 20 pi_probe_ask pi_probe_wait pi_probe_ask",
    "pi_probe_wait:",
    "Sleep 500",
    "Goto pi_probe_retry",
    "pi_probe_ask:",
    String.raw`MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${product} files are still in use, so they cannot be replaced yet. ${product} may still be running in the background.$\r$\n$\r$\nQuit ${product} (including the tray icon) and stop any running Pi tasks or terminals, then click Retry.$\r$\n$\r$\nCancel stops the installation and keeps the current version unchanged." /SD IDCANCEL IDRETRY pi_probe_retry`,
    "Pop $R9",
    "Pop $R8",
    'Abort "${PRODUCTNAME} files are in use. Installation cancelled before any file was changed."',
    "pi_probe_done:",
    "Pop $R9",
    "Pop $R8",
    String.raw`RMDir /r "$INSTDIR\resources\server\node_modules"`,
    String.raw`RMDir /r "$INSTDIR\resources\server\.next-desktop\server\route-cache"`,
    "!macroend",
  ]);
  const lastAbortAt = instructions.findLastIndex((line) => line.startsWith("Abort "));
  const firstDeleteAt = instructions.findIndex((line) => line.startsWith("RMDir "));
  assert.ok(lastAbortAt > 0 && lastAbortAt < firstDeleteAt);
});

test("the native sidecar launch does not replace the inherited Agent-directory inputs", () => {
  const launch = rust.match(/^fn start_packaged_server\([\s\S]*?^}/m)?.[0] ?? "";
  assert.match(launch, /\.join\("desktop-server\.cjs"\)/);
  assert.match(launch, /command\.spawn\(\)/);
  assert.doesNotMatch(launch, /\.(?:env_clear|envs)\s*\(|\.env(?:_remove)?\s*\(\s*"(?:HOME|USERPROFILE|PI_AGENT_HOME|PI_CODING_AGENT_DIR)"/);
});

async function seedAgent(dir, cwd, label) {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const prompt = `Existing ${label} session`;
  const settings = { defaultTools: [label === "default" ? "read" : "grep"] };
  const id = `${label}-session`;
  const session = [
    { type: "session", version: 3, id, timestamp, cwd },
    { type: "message", id: "aabbccdd", parentId: null, timestamp, message: { role: "user", content: prompt } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  const sessionPath = join(dir, "sessions", "--project--", `${id}.jsonl`);
  const settingsPath = join(dir, "settings.json");
  await mkdir(dirname(sessionPath), { recursive: true });
  await writeFile(settingsPath, JSON.stringify(settings));
  await writeFile(sessionPath, session);
  return { dir, settings, settingsPath, id, prompt, session, sessionPath };
}

for (const useOverride of [false, true]) {
  test(`Beta uses its own profile instead of Stable's ${useOverride ? "custom" : "default"} Agent directory`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-desktop-continuity-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    // No environment from the test runner: in particular no real home, Pi
    // overrides, credentials, or Node preload hooks reach the child process.
    const env = createE2EServerEnv({}, root, "start");
    env.PI_WEB_PARENT_PID = String(process.pid);
    const cwd = join(root, "project");
    await mkdir(cwd);
    const defaultAgent = await seedAgent(join(env.HOME, ".pi", "agent"), cwd, "default");
    const customAgent = await seedAgent(join(root, "custom agent"), cwd, "custom");
    const expected = await seedAgent(join(env.HOME, ".pi-beta", "agent"), cwd, "beta");
    if (useOverride) env.PI_CODING_AGENT_DIR = customAgent.dir;
    else delete env.PI_CODING_AGENT_DIR;

    const serverDir = join(root, "install", "resources", "server");
    const launcher = join(serverDir, "desktop-server.cjs");
    await mkdir(serverDir, { recursive: true });
    await copyFile(new URL("../desktop/server-launcher.cjs", import.meta.url), launcher);
    // Stand-in for Next's entrypoint; run the real desktop settings reader
    // and session scanner, not a duplicate path resolver or a network server.
    await writeFile(join(serverDir, "server.js"), `
const assert = require("node:assert/strict");
(async () => {
  assert.equal(require("node:os").homedir(), ${JSON.stringify(env.HOME)});
  const { createJiti } = await import(${JSON.stringify(import.meta.resolve("jiti"))});
  const jiti = createJiti(${JSON.stringify(import.meta.url)}, { fsCache: false });
  const { getAgentDir } = await jiti.import("@earendil-works/pi-coding-agent");
  const { getGlobalSettingsPath, readGlobalSettings } = await jiti.import("../lib/global-settings-file.ts");
  const { listSessionsIncremental } = await jiti.import("../lib/session-list-scanner.ts");
  const expected = ${JSON.stringify(expected)};
  assert.equal(getAgentDir(), expected.dir);
  assert.equal(getGlobalSettingsPath(), expected.settingsPath);
  assert.deepEqual(await readGlobalSettings(getGlobalSettingsPath(), (settings) => settings), expected.settings);
  const sessions = (await listSessionsIncremental()).map(({ id, path, firstMessage }) => ({ id, path, firstMessage }));
  assert.deepEqual(sessions, [{ id: expected.id, path: expected.sessionPath, firstMessage: expected.prompt }]);
})().catch((error) => { console.error(error); process.exitCode = 1; });
`);
    const result = spawnSync(process.execPath, [launcher], { cwd: serverDir, env, encoding: "utf8", timeout: 15_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    for (const agent of [defaultAgent, customAgent, expected]) {
      assert.equal(await readFile(agent.settingsPath, "utf8"), JSON.stringify(agent.settings));
      assert.equal(await readFile(agent.sessionPath, "utf8"), agent.session);
    }
  });
}
