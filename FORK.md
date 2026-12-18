# Pi Agent — Denis-Tang/pi-agent-desktop

`main` is the release line for one Windows desktop app. Review fixes from
[abcwyc/pi-agent-desktop](https://github.com/abcwyc/pi-agent-desktop) and
[agegr/pi-web](https://github.com/agegr/pi-web) on a branch. Select the change
and its regression test; do not reset to upstream, adopt its version or replace
our installer. Review product, privacy and permission changes separately.

## What must survive a sync

- Windows keeps **Pi Agent**, `pi-agent-desktop.exe`, `com.abcwyc.pi-agent`, the
  existing per-user NSIS installation, single-instance handoff and nine fork
  icons. The identifier is a compatibility key, not the release repository.
- Use the Pi SDK profile (`~/.pi/agent` by default, or the inherited
  `PI_CODING_AGENT_DIR`). Do not set a desktop-only profile. WebView preferences
  are separate: preserve application identity and origin as well. Do not copy
  credentials, merge histories or remove profiles during installation.
- Studio was a separate installation. Leave its files and `~/.pi-studio/agent`
  alone. The file API must protect both profiles' credential files. A Pi Agent
  upgrade replaces Pi Agent, **not** Studio. Do not run both against one profile.
- Keep the Cloud workspace picker, server settings and local draft restoration.
  A new Windows remote session can start a trusted GitHub branch on `honor-dev`
  with **Debian**. Keep local-only request checks and SDK tool isolation. See
  [Native Debian tasks](docs/agents/native-debian.md) for setup, recovery and limits.
- Terminal and project commands must not inherit desktop tokens or instance IDs;
  the native save route must recheck access. Keep Windows trace cleanup, heap
  and EPERM workarounds, Rust path remapping and installer signature verification.

## Checks before merging

Run `npm test` (includes `scripts/desktop-fork.test.mjs` and
`scripts/desktop-continuity.test.mjs`), `node_modules/.bin/tsc --noEmit` and
`npm run release:verify -- --local`. Before publishing, also run the online
`npm run release:verify` against the proposed new version. For the Cloud composer run `node e2e/work-location.mjs`
and `node e2e/servers-settings.mjs`. These use fixtures and do not certify a real
upgrade or remote task execution.

## Windows release and upgrade acceptance

1. Choose a stable version greater than every supported installed version and
   previous desktop release, including historical `desktop-v1.0.2`. Run
   `node scripts/bump-pi-agent-desktop-version.mjs <version>` explicitly. A
   no-argument component sync must not bump the desktop. Check the desktop JSON,
   Cargo manifest, lockfile and component manifest together. Run the checks above.
2. Use `npm run desktop:release -- --notes-file notes.md` on the signing machine.
   Keep the existing updater key outside Git. The script stages the installer,
   `.sig` and `latest.json` locally. Do not use inherited upstream release jobs.
3. Manual overwrite testing is not a routine release gate. Run it when the
   installer, updater installation path, signing key, or profile migration
   changes, or when investigating an upgrade regression. Keep automatic
   overwrite tests, payload checks and signature verification for every release.
   For a manual test, in a disposable Windows user/VM install the previous Pi Agent, set a sample
   preference, create a project and a session, then exit fully (including tray).
   Run the new installer over the old one without uninstalling. Confirm one Pi
   Agent uninstall entry at the previous path, correct version, saved project,
   settings and history, and that a second launch brings forward the same window.
   Repeat with a custom profile. Check Studio remains untouched. A change of
   signing key or updater endpoint may require a manual first installation;
   matching application IDs alone do not prove updater compatibility.
4. After the applicable checks and explicit approval publish the three staged files to
   `Denis-Tang/pi-agent-desktop` as `desktop-v<version>` using the release script's
   printed command. Check GitHub Latest serves the intended signed `latest.json`.
