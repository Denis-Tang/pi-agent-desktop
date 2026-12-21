; Tauri's NSIS installer only adds files: an overwrite install never clears
; the previous payload, so a stale resources/server/node_modules keeps
; shadowing the freshly installed one through Node's nearest-module
; resolution and crashes the server at import time (issue #72).
;
; NSIS_HOOK_PREINSTALL runs before the installer writes any file. node_modules
; is pure payload — nothing writes into it at runtime — so dropping it is safe
; once nothing uses the installed app any more: the installer then writes a
; complete fresh tree over it.
;
; The installer has no rollback, so anything that stops it after the delete
; (a file it cannot replace, a cancelled error dialog) leaves an app that
; cannot start: the 1.0.6 update ended with an empty node_modules tree. Tauri's
; own running-app check comes only after this hook and looks at the main
; executable alone, not at the bundled node.exe that runs the server, Pi tasks
; and terminals. So first make sure neither executable is in use: Windows
; refuses write access to a running executable, and opening an existing file
; for append writes nothing. An in-app update starts this installer while the
; app and its server are still shutting down, so keep trying for about ten
; seconds before asking the user to quit and retry. Cancel (and silent
; installs) aborts before anything has been removed, keeping the installed
; version intact. If an install still stops part-way, the shell reports the
; installation as incomplete on its next start (lib.rs payload_problems).
;
; The same goes for the page cache (issue #149): the package ships no
; server\route-cache, Next writes one at runtime from the build's prerendered
; pages and reads it before them, so an upgrade would keep serving the old UI.
; desktop-server.cjs repeats this check on start for installs made before the
; hook existed.
!macro NSIS_HOOK_PREINSTALL
  Push $R8
  Push $R9
  !if "${BUNDLEID}" == "com.denistang.pi-agent-beta"
    ; The default paths are distinct, but Browse and /D can select Stable's
    ; directory. Refuse it before probing or removing any bundled files.
    StrCmp "$INSTDIR" "$LOCALAPPDATA\Pi Agent" pi_stable_target
    ReadRegStr $R8 HKCU "Software\abcwyc\Pi Agent" ""
    StrCmp "$INSTDIR" "$R8" pi_stable_target
    IfFileExists "$INSTDIR\pi-agent-desktop.exe" pi_stable_target pi_target_ok
    pi_stable_target:
    Pop $R9
    Pop $R8
    Abort "Select a separate folder for ${PRODUCTNAME}. This folder is reserved for the stable Pi Agent."
    pi_target_ok:
  !endif
  StrCpy $R8 0
  pi_probe_retry:
  IfFileExists "$INSTDIR\${MAINBINARYNAME}.exe" 0 pi_probe_node
  ClearErrors
  FileOpen $R9 "$INSTDIR\${MAINBINARYNAME}.exe" a
  IfErrors pi_probe_busy
  FileClose $R9
  pi_probe_node:
  IfFileExists "$INSTDIR\resources\node\node.exe" 0 pi_probe_done
  ClearErrors
  FileOpen $R9 "$INSTDIR\resources\node\node.exe" a
  IfErrors pi_probe_busy
  FileClose $R9
  Goto pi_probe_done
  pi_probe_busy:
  IntOp $R8 $R8 + 1
  IntCmp $R8 20 pi_probe_ask pi_probe_wait pi_probe_ask
  pi_probe_wait:
  Sleep 500
  Goto pi_probe_retry
  pi_probe_ask:
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${PRODUCTNAME} files are still in use, so they cannot be replaced yet. ${PRODUCTNAME} may still be running in the background.$\r$\n$\r$\nQuit ${PRODUCTNAME} (including the tray icon) and stop any running Pi tasks or terminals, then click Retry.$\r$\n$\r$\nCancel stops the installation and keeps the current version unchanged." /SD IDCANCEL IDRETRY pi_probe_retry
  Pop $R9
  Pop $R8
  Abort "${PRODUCTNAME} files are in use. Installation cancelled before any file was changed."
  pi_probe_done:
  Pop $R9
  Pop $R8
  RMDir /r "$INSTDIR\resources\server\node_modules"
  RMDir /r "$INSTDIR\resources\server\.next-desktop\server\route-cache"
!macroend
