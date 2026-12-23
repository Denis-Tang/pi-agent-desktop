import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));

const desktopTagPrefix = "desktop-v";

export const componentRepositories = {
  "pi-agent-desktop": "Denis-Tang/pi-agent-desktop",
  pi: "earendil-works/pi",
  "pi-web": "agegr/pi-web",
};

export function normalizeVersion(value) {
  const normalized = String(value).trim().replace(/^v/i, "");
  if (!/^\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(normalized)) {
    throw new Error(`Invalid release version: ${value}`);
  }
  return normalized;
}

function versionParts(value) {
  const normalized = normalizeVersion(value);
  const [withoutBuild] = normalized.split("+");
  const dash = withoutBuild.indexOf("-");
  const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
  const prerelease = dash === -1 ? "" : withoutBuild.slice(dash + 1);
  const numbers = core.split(".").map(Number);
  while (numbers.length < 3) numbers.push(0);
  return { normalized, numbers, prerelease: prerelease ? prerelease.split(".") : [] };
}

export function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < 3; index++) {
    if (a.numbers[index] !== b.numbers[index]) return a.numbers[index] < b.numbers[index] ? -1 : 1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index++) {
    const l = a.prerelease[index];
    const r = b.prerelease[index];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;
    const lNumeric = /^\d+$/.test(l);
    const rNumeric = /^\d+$/.test(r);
    if (lNumeric && rNumeric) return Number(l) < Number(r) ? -1 : 1;
    if (lNumeric !== rNumeric) return lNumeric ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return 0;
}

export function desktopReleaseTag(version) {
  if (typeof version !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
    || !version.split(".").every((part) => Number.isSafeInteger(Number(part)))) {
    throw new Error(`Invalid Pi Agent version: ${version}; expected a stable version (major.minor.patch).`);
  }
  return `${desktopTagPrefix}${version}`;
}

/**
 * A component can be intentionally kept behind its upstream release only when
 * the exact bundled version and a human-readable reason are committed.
 * This keeps release verification strict by default while making fork pins
 * visible and reviewable.
 */
export function isReleasePinValid(pin, localVersion) {
  if (!pin || typeof pin !== "object" || Array.isArray(pin)) return false;
  if (typeof pin.version !== "string" || typeof pin.reason !== "string" || !pin.reason.trim()) return false;
  return normalizeVersion(pin.version) === normalizeVersion(localVersion);
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export const desktopVersionPaths = {
  package: join(rootDir, "src-tauri", "pi-agent-desktop-package.json"),
  cargo: join(rootDir, "src-tauri", "Cargo.toml"),
  lock: join(rootDir, "src-tauri", "Cargo.lock"),
};

// Only edit the desktop package, not a workspace or dependency version.
export const cargoVersionPattern = /^(\[package\][ \t]*\r?\n(?:(?![ \t]*\[)[^\r\n]*\r?\n)*?[ \t]*version[ \t]*=[ \t]*")([^"\r\n]+)(")/m;
export const desktopLockVersionPattern = /^(\[\[package\]\]\r?\nname = "pi-agent-desktop"\r?\nversion = ")([^"\r\n]+)(")/m;

export async function readLocalDesktopVersionFiles() {
  const [desktopPackage, cargo, lock] = await Promise.all([
    readJson(desktopVersionPaths.package),
    readFile(desktopVersionPaths.cargo, "utf8"),
    readFile(desktopVersionPaths.lock, "utf8"),
  ]);
  const { version } = desktopPackage;
  desktopReleaseTag(version);
  for (const [filename, fileVersion] of [
    ["Cargo.toml", cargoVersionPattern.exec(cargo)?.[2]],
    ["Cargo.lock", desktopLockVersionPattern.exec(lock)?.[2]],
  ]) {
    if (fileVersion !== version) {
      throw new Error(`${filename} version ${fileVersion ?? "missing"} does not match Pi Agent ${version}.`);
    }
  }
  return { desktopPackage, cargo, lock };
}

export async function readLocalUpstreamVersions() {
  const [appPackage, piPackage] = await Promise.all([
    readJson(join(rootDir, "package.json")),
    readJson(join(rootDir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json")),
  ]);
  return { pi: normalizeVersion(piPackage.version), "pi-web": normalizeVersion(appPackage.version) };
}

export async function readLocalComponentVersions() {
  const [{ desktopPackage }, upstream] = await Promise.all([
    readLocalDesktopVersionFiles(),
    readLocalUpstreamVersions(),
  ]);
  return { "pi-agent-desktop": desktopPackage.version, ...upstream };
}

export async function fetchLatestRelease(repository, options = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "pi-agent-desktop-release-automation",
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await (options.fetcher ?? fetch)(
    `https://api.github.com/repos/${repository}/releases/latest`,
    { headers },
  );
  if (response.status === 404 && options.allowMissing) return null;
  if (!response.ok) throw new Error(`${repository} release request failed with HTTP ${response.status}.`);
  const release = await response.json();
  if (!release || release.draft === true || release.prerelease === true
    || typeof release.tag_name !== "string" || typeof release.html_url !== "string") {
    throw new Error(`${repository} returned an invalid stable release payload.`);
  }
  return {
    version: (options.versionFromTag ?? normalizeVersion)(release.tag_name),
    tag: release.tag_name,
    url: release.html_url,
  };
}

export function fetchDesktopRelease(fetcher = fetch) {
  return fetchLatestRelease(componentRepositories["pi-agent-desktop"], {
    allowMissing: true,
    fetcher,
    versionFromTag(tag) {
      if (!tag.startsWith(desktopTagPrefix)) {
        throw new Error(`Pi Agent's latest release has tag ${tag}; expected desktop-v<version>.`);
      }
      const version = tag.slice(desktopTagPrefix.length);
      desktopReleaseTag(version);
      return version;
    },
  });
}

export async function readRemoteComponentVersions(fetcher = fetch) {
  const [pi, piWeb] = await Promise.all([
    fetchLatestRelease(componentRepositories.pi, { fetcher }),
    fetchLatestRelease(componentRepositories["pi-web"], { fetcher }),
  ]);
  return { pi, "pi-web": piWeb };
}

export function createComponentManifest(versions) {
  return {
    schemaVersion: 1,
    appVersion: versions["pi-agent-desktop"],
    components: ["pi-agent-desktop", "pi", "pi-web"].map((id) => ({
      id,
      repository: componentRepositories[id],
      version: versions[id],
    })),
  };
}
