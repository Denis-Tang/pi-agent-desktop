import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ChatWindow } from "../components/ChatWindow";
import type { RemoteTarget } from "../components/ComposerWorkLocation";
import { SessionSidebar } from "../components/SessionSidebar";
import { requestRemoteWorkspace } from "../components/remote-workspaces";
import { I18nProvider } from "../hooks/useI18n";

function Fixture() {
  const [target, setTarget] = useState<RemoteTarget>();
  const [local, setLocal] = useState("");
  return <>
    <aside className="app-sidebar sidebar-open" style={{ position: "fixed", top: 0, bottom: 0, left: 0, width: 252, zIndex: 5 }}>
      <SessionSidebar selectedSessionId={null} initialRemoteTarget={target} onSelectSession={() => {}}
        onOpenTerminal={() => {}} onNewSession={(_, cwd) => { setLocal(cwd); setTarget(undefined); }}
        onNewRemoteSession={setTarget} />
    </aside>
    <main style={{ marginLeft: 252, height: "100dvh" }}>
      {target && <ChatWindow session={null} newSessionCwd={null} newSessionDraftKey="test:remote:" initialRemoteTarget={target} />}
    </main>
    <output hidden id="target">{JSON.stringify(target ?? null)}</output>
    <output hidden id="local">{local}</output>
    <button hidden id="request" onClick={() => requestRemoteWorkspace("usb-fixture")}>Create from composer</button>
  </>;
}

createRoot(document.getElementById("root")!).render(<I18nProvider><Fixture /></I18nProvider>);
