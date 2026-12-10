# Denis-Tang/pi-agent-desktop

This fork is [abcwyc/pi-agent-desktop](https://github.com/abcwyc/pi-agent-desktop)
with as few differences as possible. Everything else, version numbers included,
follows upstream as it is.

## What differs from upstream

1. **App icon**: the nine icon files (`app/favicon.ico`, `public/icons/apple-touch-icon.png`,
   `public/icons/icon-192.png`, `public/icons/icon-512.png`, `src-tauri/icons/32x32.png`,
   `src-tauri/icons/128x128.png`, `src-tauri/icons/128x128@2x.png`, `src-tauri/icons/icon.ico`,
   `src-tauri/icons/icon.icns`).
2. **Update channel**: the in-app updater and Settings › Updates read this repository's
   releases, tagged `desktop-v<version>` (`src-tauri/tauri.conf.json` updater endpoint,
   `lib/app-updates.ts` repository and tag prefix, `APP_RELEASES_URL` in `lib/branding.ts`).
   Without this, the first in-app update would install upstream's build and its icon.
3. **Security fix** not yet upstream: terminal and project-command shells do not inherit
   `PI_DESKTOP_API_TOKEN` / `PI_DESKTOP_INSTANCE_ID`, and the save route re-checks
   (`lib/terminal-manager.ts`, `lib/project-command-env.ts`, `app/api/desktop/save/route.ts`).
   Drop it once upstream has an equivalent.
4. **Release script** (new files only): `npm run desktop:release`
   (`scripts/desktop-release-windows.mjs`, `scripts/updater-signature.mjs`,
   `scripts/windows-trace-shim.cjs`). Upstream builds in CI; the script gives the local
   Windows build a larger Node heap and an EPERM shim through `NODE_OPTIONS`, so
   upstream's build scripts stay untouched. It also drops Next's `*.nft.json` build
   traces from the payload (they list paths under the builder's home directory) and
   remaps that directory out of the Rust binary, failing if either still names it.

Anything else that differs from upstream is a mistake: check with
`git diff upstream/main -- . ':!FORK.md'`.

## Syncing with upstream

```bash
git fetch upstream --tags
git merge upstream/main        # conflicts can only touch the four items above
npm ci && npm test
```

If upstream changes an icon file, keep ours (`git checkout --ours <file>` during the merge).

## Releasing (Windows x64)

Release the version upstream released; the version number is upstream's.

```bash
npm run desktop:release -- --notes-file notes.md
gh release create desktop-v<version> -R Denis-Tang/pi-agent-desktop --target <commit> \
  --title "Pi Agent Desktop <version>" --notes-file notes.md --latest <three staged files>
```

The script prints the exact `gh` line. The updater private key lives at
`~/.tauri/pi-agent-desktop.key` (never in the repository) and must be backed up:
without it, every installed copy has to be reinstalled by hand once.
