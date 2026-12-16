import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  cargoVersionPattern,
  compareVersions,
  createComponentManifest,
  desktopLockVersionPattern,
  desktopReleaseTag,
  desktopVersionPaths,
  readLocalDesktopVersionFiles,
  readLocalUpstreamVersions,
  rootDir,
} from "./release-components.mjs";

const [next, ...extra] = process.argv.slice(2);
if (extra.length) throw new Error("Usage: node scripts/bump-pi-agent-desktop-version.mjs [new-version]");
const { desktopPackage, cargo, lock } = await readLocalDesktopVersionFiles();
const current = desktopPackage.version;

// Component sync calls this without arguments: it can refresh pi and pi-web,
// but only an explicit version can advance the desktop release.
if (next === undefined) {
  console.log(`Pi Agent ${current} unchanged; pass an explicit version to bump it.`);
} else {
  const tag = desktopReleaseTag(next);
  if (compareVersions(next, current) <= 0) throw new Error(`Pi Agent ${next} must be newer than ${current}.`);

  const upstream = await readLocalUpstreamVersions();
  const manifest = createComponentManifest({ "pi-agent-desktop": next, ...upstream });
  const setVersion = (_match, prefix, _previous, suffix) => `${prefix}${next}${suffix}`;
  const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(desktopVersionPaths.package, json({ ...desktopPackage, version: next }));
  await writeFile(desktopVersionPaths.cargo, cargo.replace(cargoVersionPattern, setVersion));
  await writeFile(desktopVersionPaths.lock, lock.replace(desktopLockVersionPattern, setVersion));
  await writeFile(join(rootDir, "src-tauri", "resources", "component-versions.json"), json(manifest));
  console.log(`Pi Agent ${current} -> ${next} (${tag})`);
}
