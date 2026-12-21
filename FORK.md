# Pi Agent Beta — Windows development line

The installed **Pi Agent** belongs to `stable`. Its application ID, existing data, signing process, GitHub Latest and `latest.json` are reserved for Stable. Do not publish this branch to that feed.

Windows Beta is a new installation (`Pi Agent Beta`, `com.denistang.pi-agent-beta`, `pi-agent-beta.exe`). The packaged launcher selects `~/.pi-beta/agent` even when launched from Stable's terminal. Do not change the user's global environment, share profiles, copy credentials, or merge scheduled tasks. Project files themselves are not cloned by switching apps. The browser development server is not a packaged Beta installation.

Keep remote projects, SSH/USB, Worker, Swarm and Relay on this development line. Port mature local changes and their tests to `stable` selectively. Review upstream changes on a branch; do not reset to upstream or adopt its release pipeline.

Before a first separate Beta install: assign a Beta build version, verify both application identities and update separation, test in a disposable Windows account with Stable already installed, and verify independent launch, tray, session histories, settings and uninstall. Do not uninstall Stable. The Beta updater and Stable release command are disabled until a separate signed Beta feed exists. Never publish a Beta as GitHub Latest.

Checks: `node --test scripts/desktop-continuity.test.mjs app/api/updates/route.test.mjs`, `node_modules/.bin/tsc --noEmit`, `npm test`, desktop payload checks and the cloud workspace fixtures. These do not replace Windows installation testing.
