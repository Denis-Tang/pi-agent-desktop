import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AtelierIcon } from "../components/AtelierIcon";
import { ChatWindow } from "../components/ChatWindow";
import { useCloudServerCatalog, type OpenComposerGitPage, type RemoteTarget } from "../components/ComposerWorkLocation";
import { SessionSidebar } from "../components/SessionSidebar";
import { WorkerTaskPanel } from "../components/WorkerTaskPanel";
import { I18nProvider } from "../hooks/useI18n";
import type { SessionInfo, SessionWorkspaceKind } from "../lib/types";

const project = "D:/fixture/acme-web";
const chat = "D:/fixture/chats";
const projects = [project, "D:/fixture/other"];
const session: SessionInfo = {
  id: "fixture-session", cwd: project, path: "D:/fixture/session.jsonl",
  created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z",
  firstMessage: "A previous task", messageCount: 1,
};

// The production composer no longer links to the standalone panel. Browser
// tests for that panel mount it directly and exercise its own task detail UI.
function FixtureWorkerPanel({ cwd, onBack, manageServers }: { cwd: string; onBack: () => void; manageServers: () => void }) {
  const { catalog, openCatalog } = useCloudServerCatalog();
  useEffect(() => { if (catalog === undefined) openCatalog(); }, [catalog, openCatalog]);
  return <WorkerTaskPanel picker={{ cwd, projects, catalog, openCatalog, manageServers, choose: () => {} }} onBack={onBack} />;
}

function Fixture() {
  const openBranches = useRef<OpenComposerGitPage | null>(null);
  const [cwd, setCwd] = useState(project);
  const [branch, setBranch] = useState<{ cwd: string; name: string | null } | null>(null);
  const [selected, setSelected] = useState<SessionInfo | null>(null);
  const [remoteTarget, setRemoteTarget] = useState<RemoteTarget | undefined>();
  const [workspaceKind, setWorkspaceKind] = useState<SessionWorkspaceKind>("project");
  const [settingsSection, setSettingsSection] = useState<string | null>(null);
  const [workerPanel, setWorkerPanel] = useState(false);
  const [workerSessions, setWorkerSessions] = useState<SessionInfo[]>([]);
  const openSession = (id: string) => {
    void fetch(`/api/sessions/${encodeURIComponent(id)}`).then(async (response) => {
      if (!response.ok) return;
      const { info } = await response.json() as { info?: SessionInfo };
      if (info) setSelected(info);
    });
  };
  const selectNoProject = () => { setSelected(null); setWorkspaceKind("chat"); setCwd(chat); };
  return <I18nProvider>
    <aside hidden className="app-sidebar">
      <SessionSidebar selectedSessionId={selected?.id ?? null} selectedCwd={cwd} skipInitialProjectSelection
        onSelectSession={setSelected} onCwdChange={(next) => { if (next) setCwd(next); }}
        onNewRemoteSession={(target) => { setSelected(null); setRemoteTarget(target); }}
        onOpenTasks={() => {}} onOpenScheduled={() => {}} onOpenArtifacts={() => {}}
        headerControls={<><button className="sidebar-chrome-button"><AtelierIcon kind="settings" size={14} /></button><button className="sidebar-chrome-button"><AtelierIcon kind="sidebar" size={14} /></button></>}
        openComposerBranchesRef={openBranches} onComposerBranchChange={setBranch} />
    </aside>
    <div style={{ height: "100dvh" }}>
      <div hidden={workerPanel} style={{ height: "100%" }}>
        <ChatWindow session={selected} workspaceKind={workspaceKind} newSessionCwd={selected ? null : cwd}
          newSessionDraftKey={selected ? null : `fixture-draft:${cwd}`} soundEnabled={false}
          initialRemoteTarget={remoteTarget} onInitialRemoteTargetChange={(target) => setRemoteTarget(target ?? undefined)}
          projectOptions={projects} onProjectChange={(next) => { setWorkspaceKind("project"); setCwd(next); }}
          onSelectProject={() => setSettingsSection("select-project")} onSelectNoProject={selectNoProject}
          composerBranch={branch?.cwd === cwd ? branch.name : null}
          onOpenBranches={(page, path) => openBranches.current?.(page, path)} onOpenSettings={setSettingsSection}
          onWorkerSessionCreated={(workerSession) => {
            setWorkerSessions((entries) => [...entries, workerSession]);
            setSelected(workerSession);
            setRemoteTarget(undefined);
          }}
          onOpenSession={openSession} />
      </div>
      {workerPanel && <FixtureWorkerPanel cwd={cwd} onBack={() => setWorkerPanel(false)} manageServers={() => setSettingsSection("servers")} />}
    </div>
    <nav hidden>
      <output id="fixture-settings">{settingsSection}</output>
      <output id="fixture-session">{selected?.id}</output>
      <output id="fixture-worker-sessions">{JSON.stringify(workerSessions)}</output>
      <button id="fixture-new" onClick={() => { setSelected(null); setRemoteTarget(undefined); setWorkspaceKind("project"); setCwd(project); }}>New</button>
      <button id="fixture-existing" onClick={() => setSelected(session)}>Existing</button>
      <button id="fixture-chat" onClick={selectNoProject}>Chat</button>
      <button id="fixture-legacy-history" onClick={() => openSession("remote-fixture-session")}>Open legacy Debian history</button>
      <button id="fixture-worker-panel" onClick={() => setWorkerPanel(true)}>Open standalone Worker panel</button>
    </nav>
  </I18nProvider>;
}

createRoot(document.getElementById("root")!).render(<Fixture />);
