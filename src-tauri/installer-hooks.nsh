; Tauri's NSIS installer only adds files: an overwrite install never clears
; the previous payload, so a stale resources/server/node_modules keeps
; shadowing the freshly installed one through Node's nearest-module
; resolution and crashes the server at import time (issue #72).
;
; Replace the generated Next build as a unit. This reclaims build traces
; shipped by older installers and clears the stale page cache (issue #149).
!macro NSIS_HOOK_PREINSTALL
  ; Tauri's built-in running-app check follows this hook. Handle cancellation
  ; before removing any files from the current installation.
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  RMDir /r "$INSTDIR\resources\server\node_modules"
  RMDir /r "$INSTDIR\resources\server\.next-desktop"
!macroend
