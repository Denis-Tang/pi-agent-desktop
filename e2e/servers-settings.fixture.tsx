import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { SettingsPanel } from "../components/SettingsPanel";
import { I18nProvider } from "../hooks/useI18n";
import { THEME_INIT_SCRIPT } from "../lib/theme";

window.eval(THEME_INIT_SCRIPT);
window.addEventListener("pi:cloud-servers-changed", () => {
  const root = document.documentElement;
  root.dataset.changes = String(Number(root.dataset.changes ?? 0) + 1);
});

const originalFetch = window.fetch;
window.fetch = (input, options) => {
  if (typeof input === "string" && input.startsWith("/api/cloud/")) {
    if (options?.cache !== "no-store" || new Headers(options.headers).get("X-Pi-Cloud") !== "status") {
      throw new Error("Missing development-server request guard");
    }
  }
  return originalFetch(input, options);
};

function Fixture() {
  const [open, setOpen] = useState(true);
  return <I18nProvider>
    <div className="app-shell" style={{ height: "100dvh" }}>
      {open && <SettingsPanel cwd={null} sessionId={null} initialSection="servers" openAtHome={location.search === "?home"}
        onClose={() => setOpen(false)} onSessionReloaded={() => {}} quoteSelectionEnabled
        onQuoteSelectionChange={() => {}} soundEnabled={false} onSoundToggle={() => {}} />}
    </div>
  </I18nProvider>;
}

createRoot(document.getElementById("root")!).render(<Fixture />);
