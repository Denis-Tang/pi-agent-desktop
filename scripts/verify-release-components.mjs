import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  compareVersions,
  createComponentManifest,
  fetchDesktopRelease,
  isReleasePinValid,
  readLocalComponentVersions,
  readRemoteComponentVersions,
  rootDir,
} from "./release-components.mjs";

const args = process.argv.slice(2);
const localOnly = args.length === 1 && args[0] === "--local";
if (args.length && !localOnly) throw new Error("Usage: npm run release:verify -- [--local]");

const local = await readLocalComponentVersions();
const pins = localOnly ? {} : JSON.parse(await readFile(join(rootDir, "scripts", "release-component-pins.json"), "utf8"));
const problems = [];
if (!localOnly) {
  const [remote, desktop] = await Promise.all([readRemoteComponentVersions(), fetchDesktopRelease()]);
  for (const id of ["pi", "pi-web"]) {
    if (compareVersions(local[id], remote[id].version) !== 0 && !isReleasePinValid(pins[id], local[id])) {
      problems.push(`${id} is ${local[id]}; latest Release is ${remote[id].version}`);
    }
  }
  if (desktop && compareVersions(local["pi-agent-desktop"], desktop.version) <= 0) {
    problems.push(`Pi Agent ${local["pi-agent-desktop"]} must be newer than its published release ${desktop.tag}.`);
  }
}

const expectedManifest = createComponentManifest(local);
const actualManifest = JSON.parse(await readFile(
  join(rootDir, "src-tauri", "resources", "component-versions.json"),
  "utf8",
));
if (JSON.stringify(actualManifest) !== JSON.stringify(expectedManifest)) {
  problems.push("component-versions.json does not match the bundled package versions");
}

if (problems.length > 0) {
  throw new Error(`Release verification failed:\n- ${problems.join("\n- ")}`);
}
console.log(
  `Verified pi-agent-desktop ${local["pi-agent-desktop"]}, pi ${local.pi}${isReleasePinValid(pins.pi, local.pi) ? " (pinned)" : ""}, pi-web ${local["pi-web"]}${isReleasePinValid(pins["pi-web"], local["pi-web"]) ? " (pinned)" : ""}.`,
);
