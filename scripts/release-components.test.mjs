import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  compareVersions,
  createComponentManifest,
  desktopReleaseTag,
  fetchDesktopRelease,
  isReleasePinValid,
  normalizeVersion,
  readRemoteComponentVersions,
  rootDir,
} from "./release-components.mjs";

test("normalizes GitHub release tags", () => {
  assert.equal(normalizeVersion("v0.81.1"), "0.81.1");
  assert.equal(normalizeVersion("0.7.17"), "0.7.17");
  assert.throws(() => normalizeVersion("latest"), /Invalid release version/);
});

test("compares stable and prerelease versions", () => {
  assert.equal(compareVersions("0.81.1", "0.81.0"), 1);
  assert.equal(compareVersions("0.81", "0.81.0"), 0);
  assert.equal(compareVersions("1.0.0-rc.2", "1.0.0-rc.10"), -1);
  assert.equal(compareVersions("1.0.0", "1.0.0-rc.10"), 1);
  assert.equal(compareVersions("1.0.0-alpha-1", "1.0.0-alpha-2"), -1);
  assert.equal(compareVersions("1.0.0-alpha-2", "1.0.0-alpha-1"), 1);
  assert.equal(compareVersions("1.0.0-alpha", "1.0.0-alpha-1"), -1);
});

test("Pi Agent uses stable desktop-v tags without a new minimum version", () => {
  assert.equal(desktopReleaseTag("0.9.1"), "desktop-v0.9.1");
  for (const bad of ["0.9", "v0.9.1", "desktop-v0.9.1", "0.9.1-rc.1", "0.9.1+build", "00.9.1", "0.9.1 "]) {
    assert.throws(() => desktopReleaseTag(bad), /Invalid Pi Agent version/);
  }
});

test("release verification reads Pi Agent's own desktop-v release, not upstream or Studio", async () => {
  const releases = "https://github.com/Denis-Tang/pi-agent-desktop/releases";
  const release = (tag) => Response.json({ tag_name: tag, html_url: `${releases}/tag/${tag}` });
  assert.deepEqual(await fetchDesktopRelease(async (url) => {
    assert.equal(url, "https://api.github.com/repos/Denis-Tang/pi-agent-desktop/releases/latest");
    return release("desktop-v0.9.2");
  }), { version: "0.9.2", tag: "desktop-v0.9.2", url: `${releases}/tag/desktop-v0.9.2` });
  for (const bad of ["v9.0.0", "studio-v9.0.0", "desktop-v0.9.2-rc.1"]) {
    await assert.rejects(fetchDesktopRelease(async () => release(bad)), /expected desktop-v|Invalid Pi Agent version/);
  }
  assert.equal(await fetchDesktopRelease(async () => new Response(null, { status: 404 })), null);
  await assert.rejects(fetchDesktopRelease(async () => new Response(null, { status: 503 })), /503/);
});

test("upstream sync only resolves the pi and pi-web releases", async () => {
  const versions = {
    "https://api.github.com/repos/earendil-works/pi/releases/latest": "v1.8.0",
    "https://api.github.com/repos/agegr/pi-web/releases/latest": "v0.15.0",
  };
  const remote = await readRemoteComponentVersions(async (url) => {
    assert.ok(Object.hasOwn(versions, url), `unexpected release lookup: ${url}`);
    return Response.json({ tag_name: versions[url], html_url: url });
  });
  assert.deepEqual(Object.keys(remote), ["pi", "pi-web"]);
  assert.equal(remote.pi.version, "1.8.0");
  assert.equal(remote["pi-web"].version, "0.15.0");
});

test("no-argument validation is offline and read-only; an explicit bump updates only desktop version files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-agent-versions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const write = async (file, contents) => {
    const path = join(dir, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  };
  const read = (file) => readFile(join(dir, file), "utf8");
  await mkdir(join(dir, "scripts"));
  const bump = "bump-pi-agent-desktop-version.mjs";
  const verify = "verify-release-components.mjs";
  for (const file of ["release-components.mjs", bump, verify]) {
    await cp(join(rootDir, "scripts", file), join(dir, "scripts", file));
  }
  await write("no-network.mjs", 'globalThis.fetch = () => { throw new Error("Unexpected network request"); };\n');
  const run = (script, ...args) => execFileSync(process.execPath, ["--import", "./no-network.mjs", `scripts/${script}`, ...args], {
    cwd: dir,
    encoding: "utf8",
    stdio: "pipe",
  });
  const cargoPath = "src-tauri/Cargo.toml";
  const lockPath = "src-tauri/Cargo.lock";
  const packagePath = "src-tauri/pi-agent-desktop-package.json";
  const manifestPath = "src-tauri/resources/component-versions.json";
  const desktopFiles = {
    [cargoPath]: '[workspace.package]\r\nversion = "5.0.0"\r\n[package]\r\nname = "pi-agent-desktop"\r\nversion = "0.9.1"\r\n',
    [lockPath]: '[[package]]\r\nname = "pi-agent-desktop"\r\nversion = "0.9.1"\r\n\r\n[[package]]\r\nname = "tauri"\r\nversion = "2.10.2"\r\n',
    [packagePath]: '{"name":"pi-agent-desktop","version":"0.9.1","private":true}\n',
    [manifestPath]: '{}\n',
  };
  await Promise.all(Object.entries(desktopFiles).map(([file, contents]) => write(file, contents)));
  assert.match(run(bump), /Pi Agent 0\.9\.1 unchanged/);
  assert.throws(() => run(bump, "0.9.2", "extra"), /Usage:/);
  assert.throws(() => run(bump, "v0.9.2"), /Invalid Pi Agent version/);
  for (const version of ["0.9.0", "0.9.1"]) assert.throws(() => run(bump, version), /must be newer/);
  assert.throws(() => run(bump, "0.9.2"), /ENOENT/); // No installed component versions yet.
  for (const [file, contents] of Object.entries(desktopFiles)) assert.equal(await read(file), contents);

  const upstreamFiles = {
    "package.json": '{"version":"0.15.0"}\n',
    "node_modules/@earendil-works/pi-coding-agent/package.json": '{"version":"1.8.0"}\n',
  };
  await Promise.all(Object.entries(upstreamFiles).map(([file, contents]) => write(file, contents)));
  assert.throws(() => run(verify, "--local"), /component-versions\.json does not match/);
  assert.match(run(bump, "0.9.2"), /desktop-v0\.9\.2/);
  assert.match(run(bump), /Pi Agent 0\.9\.2 unchanged/);
  assert.match(run(verify, "--local"), /Verified pi-agent-desktop 0\.9\.2/);
  for (const file of [cargoPath, lockPath]) {
    assert.equal(await read(file), desktopFiles[file].replace('"0.9.1"', '"0.9.2"'));
  }
  assert.deepEqual(JSON.parse(await read(packagePath)), { name: "pi-agent-desktop", version: "0.9.2", private: true });
  assert.deepEqual(JSON.parse(await read(manifestPath)), createComponentManifest({
    "pi-agent-desktop": "0.9.2", pi: "1.8.0", "pi-web": "0.15.0",
  }));
  for (const [file, contents] of Object.entries(upstreamFiles)) assert.equal(await read(file), contents);

  for (const [file, name] of [[cargoPath, "Cargo.toml"], [lockPath, "Cargo.lock"]]) {
    const updated = await read(file);
    await write(file, desktopFiles[file]);
    assert.throws(() => run(bump), { message: new RegExp(`${name} version 0\\.9\\.1 does not match Pi Agent 0\\.9\\.2`) });
    await write(file, updated);
  }
});

test("only accepts explicit pins for the exact bundled component version", () => {
  assert.equal(isReleasePinValid({ version: "0.8.7", reason: "Fork compatibility review" }, "0.8.7"), true);
  assert.equal(isReleasePinValid({ version: "0.8.8", reason: "Wrong version" }, "0.8.7"), false);
  assert.equal(isReleasePinValid({ version: "0.8.7", reason: "" }, "0.8.7"), false);
});

test("writes an auditable three-component manifest", () => {
  assert.deepEqual(
    createComponentManifest({ "pi-agent-desktop": "0.1.0", pi: "0.81.1", "pi-web": "0.7.17" }),
    {
      schemaVersion: 1,
      appVersion: "0.1.0",
      components: [
        { id: "pi-agent-desktop", repository: "Denis-Tang/pi-agent-desktop", version: "0.1.0" },
        { id: "pi", repository: "earendil-works/pi", version: "0.81.1" },
        { id: "pi-web", repository: "agegr/pi-web", version: "0.7.17" },
      ],
    },
  );
});
