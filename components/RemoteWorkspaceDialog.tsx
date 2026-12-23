import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { useMenuPlacement } from "@/hooks/useMenuPlacement";
import { useMenuNavigation } from "@/hooks/useMenuNavigation";
import { isImeComposing } from "@/lib/ime";
import { focusModalPanel, listenForPanelEscape } from "@/lib/stacked-dialog";
import { MAX_PROJECT_NAME_LENGTH, projectDisplayName } from "@/lib/session-ui-state-shared";
import { AppSelect } from "./AppSelect";
import { AtelierIcon } from "./AtelierIcon";
import type { CloudServer, RemoteTarget } from "./ComposerWorkLocation";
import { GithubResults } from "./ComposerWorkLocationChoices";
import { isGithubWorkspaceRepo, remoteWorkspaceKey, saveRemoteWorkspace, type RemoteWorkspace } from "./remote-workspaces";

const messages = {
  local: ["Open local folder", "打开本地文件夹", "開啟本機資料夾"],
  create: ["New remote project", "新建远端项目", "新增遠端專案"],
  name: ["Project name", "项目名称", "專案名稱"],
  back: ["Back", "返回", "返回"],
  next: ["Continue", "继续", "繼續"],
  skip: ["Skip GitHub", "跳过 GitHub", "略過 GitHub"],
  useRepo: ["Use this repository", "使用此仓库", "使用此儲存庫"],
  chooseDevice: ["Choose a device", "选择设备", "選擇裝置"],
  chooseRepoNote: ["Choose a repository from your signed-in GitHub account, or skip to start with an empty project.",
    "手动选择已登录的 GitHub 仓库，或跳过以创建空项目。", "手動選擇已登入的 GitHub 儲存庫，或略過以建立空白專案。"],
} as const;

/** Generate an RFC 4122 v4 UUID even on non-HTTPS LAN origins where crypto.randomUUID is unavailable. */
export function newWorkspaceUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Resolve the active enabled server, falling back to the sole enabled server when a remembered ID is stale. */
export function resolveRemoteWorkspaceServer(
  servers: readonly CloudServer[] | null | undefined,
  selectedId: string,
): CloudServer | undefined {
  const enabled = servers?.filter((server) => server.enabled) ?? [];
  return enabled.find((item) => item.id === selectedId) ?? (enabled.length === 1 ? enabled[0] : undefined);
}

function useWorkspaceText() {
  const { locale } = useI18n();
  return (key: keyof typeof messages) => messages[key][locale === "zh-CN" ? 1 : locale === "zh-TW" ? 2 : 0];
}

export function RemoteWorkspaceAddMenu({ trigger, close, openLocal, openRemote }: {
  trigger: HTMLButtonElement;
  close: () => void;
  openLocal: () => void;
  openRemote: () => void;
}) {
  const { t } = useI18n();
  const tr = useWorkspaceText();
  const menu = useRef<HTMLDivElement>(null);
  const [anchor] = useState(() => {
    const { top, bottom, right } = trigger.getBoundingClientRect();
    return { top, bottom, right };
  });
  const position = useMenuPlacement(anchor, menu);
  useMenuNavigation(true, menu, close);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !trigger.contains(event.target)) close();
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", close);
    };
  }, [close, trigger]);

  return createPortal(<div ref={menu} role="menu" aria-label={t("sidebar.addProject")}
    className="native-popover app-menu remote-workspace-add-menu" style={position ?? { visibility: "hidden" }}>
    <button type="button" role="menuitem" className="app-menu-option" onClick={openLocal}>
      <AtelierIcon kind="folder" size={16} /><span className="app-menu-copy">{tr("local")}</span>
    </button>
    <button type="button" role="menuitem" className="app-menu-option" onClick={openRemote}>
      <AtelierIcon kind="cloud" size={16} /><span className="app-menu-copy">{tr("create")}</span>
    </button>
  </div>, document.body);
}

export function RemoteWorkspaceDialog({ servers, preferredServerId, workspaces, close, openDraft }: {
  servers: readonly CloudServer[] | null | undefined;
  preferredServerId: string;
  workspaces: readonly RemoteWorkspace[];
  close: () => void;
  openDraft: (target: RemoteTarget) => void;
}) {
  const { t } = useI18n();
  const tr = useWorkspaceText();
  const id = useId();
  const dialog = useRef<HTMLFormElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const [device, setDevice] = useState(preferredServerId);
  const [name, setName] = useState("");
  const [repoStep, setRepoStep] = useState(false);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [repo, setRepo] = useState("");
  const enabled = servers?.filter((server) => server.enabled) ?? [];
  const server = resolveRemoteWorkspaceServer(servers, device);
  const workspaceName = projectDisplayName(name);
  useLayoutEffect(() => focusModalPanel(document, dialog.current), []);
  // The portaled AppSelect handles its own Escape before this listener sees it.
  useEffect(() => listenForPanelEscape(document, close), [close]);
  useEffect(() => {
    (repoStep ? searchField.current : nameField.current)?.focus({ preventScroll: true });
  }, [repoStep]);

  const save = (chosenRepo?: string) => {
    if (!server || !workspaceName || (chosenRepo && !isGithubWorkspaceRepo(chosenRepo))) return;
    const entry: RemoteWorkspace = { serverId: server.id, name: workspaceName, repo: chosenRepo ?? `pi-workspace/${newWorkspaceUuid()}` };
    const workspace = workspaces.find((item) => remoteWorkspaceKey(item) === remoteWorkspaceKey(entry)) ?? entry;
    saveRemoteWorkspace(workspace);
    openDraft({ server, repo: workspace.repo, branch: "" });
  };
  const title = repoStep ? t("chat.locationGithubRepos") : tr("create");
  return createPortal(<div className="project-trust-backdrop" onClick={(event) => {
    event.stopPropagation();
    if (event.target === event.currentTarget) close();
  }}>
    <form ref={dialog} className="project-trust-dialog remote-workspace-dialog" role="dialog" aria-modal="true"
      aria-labelledby={`${id}-title`} tabIndex={-1} onSubmit={(event) => {
        event.preventDefault();
        if (!repoStep && server && workspaceName) setRepoStep(true);
        else if (repoStep && repo) save(repo);
      }} onKeyDown={(event) => {
        if (event.key === "Enter" && isImeComposing(event)) { event.preventDefault(); return; }
        if (event.key !== "Tab") return;
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)"));
        const first = controls[0], last = controls.at(-1);
        if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) {
          event.preventDefault(); last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault(); first?.focus();
        }
      }}>
      <div className="project-trust-body"><div className="project-trust-content">
        <div id={`${id}-title`} className="project-trust-title">{title}</div>
        {!repoStep ? <>
          <div className="remote-workspace-field">
            <span>{t("chat.workLocation")}</span>
            <AppSelect aria-label={t("chat.workLocation")} value={server?.id ?? ""} disabled={!enabled.length}
              placeholder={tr("chooseDevice")} onValueChange={setDevice} options={enabled.map((item) => ({
                value: item.id, label: `${item.name} · ${item.transport === "usb" ? "USB" : "SSH"}`,
              }))} />
          </div>
          {!enabled.length && <div className="project-trust-text" role="status">{t(servers === undefined ? "chat.cloudServersLoading"
            : servers === null ? "chat.cloudServersUnavailable" : "chat.cloudNoServers")}</div>}
          <label className="remote-workspace-field">{tr("name")}
            <input ref={nameField} value={name} onChange={(event) => setName(event.target.value)} maxLength={MAX_PROJECT_NAME_LENGTH} />
          </label>
        </> : <>
          <p className="project-trust-text">{name.trim()} · {server?.name ?? t("chat.cloudServerUnavailable")}</p>
          <p className="project-trust-text">{tr("chooseRepoNote")}</p>
          <div className="workspace-picker">
            <div className="workspace-search"><input ref={searchField} type="search" autoComplete="off"
              aria-label={t("chat.cloudRepoSearch")} placeholder={t("chat.cloudRepoSearch")} value={search} maxLength={255}
              onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={(event) => { composing.current = false; setQuery(event.currentTarget.value.trim()); }}
              onChange={(event) => { setSearch(event.target.value); if (!composing.current) setQuery(event.target.value.trim()); }} />
            </div>
            {query && <div className="app-menu remote-workspace-repo-list" role="menu" aria-label={title}>
              <GithubResults key={query} repo={null} query={query} active={repo} select={(picked) => {
                if (isGithubWorkspaceRepo(picked)) setRepo(picked);
              }} />
            </div>}
          </div>
        </>}
      </div></div>
      <div className="project-trust-footer">
        <button type="button" className="project-trust-button" onClick={repoStep ? () => setRepoStep(false) : close}>
          {repoStep ? tr("back") : t("servers.cancel")}
        </button>
        {repoStep && <button type="button" className="project-trust-button" disabled={!server} onClick={() => save()}>{tr("skip")}</button>}
        <button type="submit" className="project-trust-button is-primary" disabled={!server || !workspaceName || (repoStep && !repo)}>
          {repoStep ? tr("useRepo") : tr("next")}
        </button>
      </div>
    </form>
  </div>, document.body);
}
