#!/usr/bin/env bash
# Run the repository's production E2Es without reusing a live build or changing its dependencies.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
if [[ $OSTYPE == msys* ]]; then command -v pwsh >/dev/null; fi
mkdir -p test-results
# Keep fixture projects outside the checkout: Pi discovers .agents/skills in ancestors.
work=$(mktemp -d "$(cd .. && pwd -P)/verify-pi-agent-XXXXXXXX")
out="$PWD/test-results/${work##*/}"
cleanup() {
  local status=$?
  if [[ -d $work/src/test-results ]]; then mv "$work/src/test-results" "$out/artifacts"; fi
  if [[ $OSTYPE == msys* ]]; then
    VERIFY_TMP=$(cygpath -aw "$work") pwsh -NoProfile -NonInteractive -WindowStyle Hidden -Command \
      'Remove-Item -LiteralPath $env:VERIFY_TMP -Recurse -Force -ErrorAction Stop'
  else
    rm -rf -- "$work"
  fi
  test ! -e "$work"
  printf 'Temporary removed; exit %s\n' "$status" | tee -a "$out/run.log"
}
trap cleanup EXIT
mkdir "$out" "$work/src" "$work/tmp"
printf 'Evidence: %s\nTemporary: %s\nWorking tree: %s (Node %s)\n' \
  "$out" "$work" "$(git rev-parse --short HEAD)" "$(node -v)" | tee "$out/run.log"

# Read working files, not HEAD. Include new source files but not unrelated top-level folders.
{
  git ls-files -z --cached &&
    git ls-files -z --others --exclude-standard -- app bin components desktop e2e hooks lib public scripts
} | while IFS= read -r -d '' file; do
  if [[ -f $file && ! -L $file ]]; then printf '%s\0' "$file"; fi
done | tar --null -T - -cf - | tar -xf - -C "$work/src"

(
  cd "$work/src"
  # Do not inherit desktop tokens, provider keys, PWDEBUG or a staged E2E_SERVER_DIR.
  os=()
  for key in PATH HOME USERPROFILE APPDATA LOCALAPPDATA SYSTEMROOT WINDIR COMSPEC PATHEXT PROGRAMFILES LANG PLAYWRIGHT_BROWSERS_PATH; do
    if [[ -n ${!key:-} ]]; then os+=("$key=${!key}"); fi
  done
  run() {
    printf '\n+ %s\n' "$*" | tee -a "$out/run.log"
    env -i "${os[@]}" TMP="$work/tmp" TEMP="$work/tmp" TMPDIR="$work/tmp" \
      PI_WEB_DESKTOP_BUILD=1 NEXT_TELEMETRY_DISABLED=1 E2E_SERVER_MODE=start "$@" 2>&1 | tee -a "$out/run.log"
  }
  run npm ci --prefer-offline --no-audit --no-fund
  run node scripts/check-installed-deps.mjs
  run node node_modules/next/dist/bin/next build --webpack
  run node e2e/page-open.mjs
  run node e2e/run.mjs
)
