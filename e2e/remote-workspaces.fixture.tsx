import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ChatWindow } from "../components/ChatWindow";
import { SessionSidebar } from "../components/SessionSidebar";
import { SettingsPanel } from "../components/SettingsPanel";
import { requestRemoteWorkspace } from "../components/remote-workspaces";
import { I18nProvider } from "../hooks/useI18n";

function Fixture() {
  const [local, setLocal] = useState("");
  const [settings, setSettings] = useState(false);
  return <>
    <aside className="app-sidebar sidebar-open" style={{ position: "fixed", top: 0, bottom: 0, left: 0, width: 252, zIndex: 5 }}>
      <SessionSidebar selectedSessionId={null} onSelectSession={() => {}}
        onOpenTerminal={() => {}} onNewSession={(_, cwd) => setLocal(cwd)} />
    </aside>
    <main style={{ marginLeft: 252, height: "100dvh" }}>
      {local && <ChatWindow session={null} newSessionCwd={local} newSessionDraftKey="test:local" />}
    </main>
    {settings && <SettingsPanel cwd={null} sessionId={null} initialSection="servers" onClose={() => setSettings(false)}
      onSessionReloaded={() => {}} quoteSelectionEnabled={false} onQuoteSelectionChange={() => {}}
      soundEnabled={false} onSoundToggle={() => {}} />}
    <output hidden id="local">{local}</output>
    <button hidden id="settings" onClick={() => setSettings(true)}>Open saved Servers settings</button>
    <button hidden id="request" onClick={() => requestRemoteWorkspace("usb-fixture")}>Create from composer</button>
  </>;
}

createRoot(document.getElementById("root")!).render(<I18nProvider><Fixture /></I18nProvider>);
