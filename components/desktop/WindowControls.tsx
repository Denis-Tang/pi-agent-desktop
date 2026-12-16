"use client";

import { useCallback, useEffect, useState } from "react";
import { AtelierIcon } from "../AtelierIcon";

import { isTauriDesktop } from "@/lib/desktop-updater";
import {
  closeWindow,
  isWindowMaximized,
  minimizeWindow,
  toggleMaximizeWindow,
} from "@/lib/desktop-window";

import { useDesktopChrome } from "./useDesktopChrome";

/**
 * Minimize / maximize / close buttons for a frameless desktop window.
 *
 * Renders nothing in the browser, and nothing on macOS either — there the
 * native traffic lights stay visible and the top bar just insets around them.
 * Self-contained on purpose: the host only has to mount it, so upstream layout
 * files carry a single line instead of the state, effects and icons.
 */
export function WindowControls() {
  const { isDesktop, isMacOS } = useDesktopChrome();
  const [maximized, setMaximized] = useState(false);
  const drawsOwnControls = isDesktop && !isMacOS;

  useEffect(() => {
    if (!isTauriDesktop() || !drawsOwnControls) return;

    const refresh = () => { void isWindowMaximized().then(setMaximized); };
    refresh();
    window.addEventListener("resize", refresh);
    return () => window.removeEventListener("resize", refresh);
  }, [drawsOwnControls]);

  const handleToggleMaximize = useCallback(async () => {
    await toggleMaximizeWindow();
    setMaximized(await isWindowMaximized());
  }, []);

  if (!drawsOwnControls) return null;

  return (
    <div className="window-controls">
      <button
        type="button"
        className="window-control-btn"
        aria-label="Minimize"
        onClick={() => { void minimizeWindow(); }}
      >
        <AtelierIcon kind="minus" size={12} />
      </button>
      <button
        type="button"
        className="window-control-btn"
        aria-label={maximized ? "Restore" : "Maximize"}
        onClick={() => { void handleToggleMaximize(); }}
      >
        <AtelierIcon kind={maximized ? "restore" : "maximize"} size={12} />
      </button>
      <button
        type="button"
        className="window-control-btn window-control-btn--close"
        aria-label="Close"
        onClick={() => { void closeWindow(); }}
      >
        <AtelierIcon kind="close" size={12} />
      </button>
    </div>
  );
}
