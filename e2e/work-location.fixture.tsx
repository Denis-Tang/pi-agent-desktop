import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AtelierIcon } from "../components/AtelierIcon";
import { ChatWindow } from "../components/ChatWindow";
import type { OpenComposerGitPage } from "../components/ComposerWorkLocation";
import { SessionSidebar } from "../components/SessionSidebar";
import { I18nProvider } from "../hooks/useI18n";
import type { SessionInfo, SessionWorkspaceKind } from "../lib/types";

const project = "D:/fixture/acme-web";
const chat = "D:/fixture/chats";
const session: SessionInfo = {
  id: "fixture-session", cwd: project, path: "D:/fixture/session.jsonl",
  created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z",
  firstMessage: "A previous task", messageCount: 1,
};

function Fixture() {
  const openBranches = useRef<OpenComposerGitPage | null>(null);
  const [cwd, setCwd] = useState(project);
  const [branch, setBranch] = useState<{ cwd: string; name: string | null } | null>(null);
  const [selected, setSelected] = useState<SessionInfo | null>(null);
  const [workspaceKind, setWorkspaceKind] = useState<SessionWorkspaceKind>("project");
  const [settingsSection, setSettingsSection] = useState<string | null>(null);
  return <I18nProvider>
    <aside hidden className="app-sidebar">
      <SessionSidebar selectedSessionId={selected?.id ?? null} selectedCwd={cwd} skipInitialProjectSelection
        onSelectSession={setSelected} onCwdChange={(next) => { if (next) setCwd(next); }}
        onOpenTasks={() => {}} onOpenScheduled={() => {}} onOpenArtifacts={() => {}}
        headerControls={<><button className="sidebar-chrome-button"><AtelierIcon kind="settings" size={14} /></button><button className="sidebar-chrome-button"><AtelierIcon kind="sidebar" size={14} /></button></>}
        openComposerBranchesRef={openBranches} onComposerBranchChange={setBranch} />
    </aside>
    <div style={{ height: "100dvh" }}>
      <ChatWindow session={selected} workspaceKind={workspaceKind} newSessionCwd={selected ? null : cwd}
        newSessionDraftKey={selected ? null : `fixture-draft:${cwd}`} soundEnabled={false}
        projectOptions={[project, "D:/fixture/other"]} onProjectChange={setCwd}
        onSelectProject={() => setSettingsSection("select-project")}
        composerBranch={branch?.cwd === cwd ? branch.name : null}
        onOpenBranches={(page, path) => openBranches.current?.(page, path)} onOpenSettings={setSettingsSection}
        onRemoteSessionCreated={setSelected}
        onOpenSession={(id) => {
          void fetch(`/api/sessions/${encodeURIComponent(id)}`).then(async (response) => {
            if (!response.ok) return;
            const { info } = await response.json() as { info?: SessionInfo };
            if (info) setSelected(info);
          });
        }} />
    </div>
    <nav hidden>
      <output id="fixture-settings">{settingsSection}</output>
      <output id="fixture-session">{selected?.id}</output>
      <button id="fixture-new" onClick={() => { setSelected(null); setWorkspaceKind("project"); setCwd(project); }}>New</button>
      <button id="fixture-existing" onClick={() => setSelected(session)}>Existing</button>
      <button id="fixture-chat" onClick={() => { setSelected(null); setWorkspaceKind("chat"); setCwd(chat); }}>Chat</button>
    </nav>
  </I18nProvider>;
}

createRoot(document.getElementById("root")!).render(<Fixture />);
