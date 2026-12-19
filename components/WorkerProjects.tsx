import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { MAX_SETUP_SCRIPT_BYTES, sameProject, validSetupScript, type WorkerProjectSummary } from "@/lib/worker-projects";
import { workerSessionId } from "@/lib/worker-chat";
import { ConfigButton } from "./SettingsUi";
import { requestWorker } from "./worker-task-client";
import { useWorkerAction } from "./WorkerTaskDetail";
import { useWorkerProject, useWorkerTaskText } from "./worker-task-text";

type Props = { serverId: string; disabled: boolean };

export function WorkerProjects({ serverId, disabled }: Props) {
  const { t } = useI18n();
  const tr = useWorkerTaskText();
  const [rows, setRows] = useState<WorkerProjectSummary[]>();
  const [failed, setFailed] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void requestWorker(serverId, "projects", {}, controller.signal).then(({ projects }) => {
      setRows(projects);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [serverId, revision]);
  return <section className="worker-projects">
    <h5 className="settings-option-title">{t("projects.title")}</h5>
    {failed ? <div role="alert">{t("projects.error")} <ConfigButton size="small" onClick={() => {
      setFailed(false);
      refresh(n => n + 1);
    }}>{tr("workerTask.retry")}</ConfigButton></div>
      : !rows ? <p role="status">{t("projects.loading")}</p>
      : !rows.length ? <p>{t("projects.empty")}</p> : null}
    {rows?.map(row => <ProjectRow key={row.repo} row={row} serverId={serverId} disabled={disabled}
      onDelete={() => setRows(list => list?.filter(item => item.repo !== row.repo))}
      onClear={() => refresh(n => n + 1)} />)}
  </section>;
}

export function canDeleteProject(repo: string, input: string) {
  return repo === input;
}

export function validProjectEdit(value: string) {
  return value === "" || validSetupScript(value);
}

function ProjectRow({ row, serverId, disabled, onDelete, onClear }: Props & {
  row: WorkerProjectSummary; onDelete: () => void; onClear: () => void;
}) {
  const { t } = useI18n();
  const { repo, sizes, sessions } = row;
  const projects = useWorkerProject();
  const action = useWorkerAction();
  const [saved, setSaved] = useState(row.setup ?? "");
  const [script, setScript] = useState(saved);
  const [confirmation, setConfirmation] = useState<"clear" | "delete">();
  const [input, setInput] = useState("");
  const valid = validProjectEdit(script);
  const busy = disabled || action.busy;
  const size = (bytes: number | null) => bytes === null ? t("projects.timeout")
    : bytes < 1024 ? bytes + " B" : bytes < 1024 ** 2 ? Math.ceil(bytes / 1024) + " KiB"
    : bytes < 1024 ** 3 ? (bytes / 1024 ** 2).toFixed(1) + " MiB" : (bytes / 1024 ** 3).toFixed(1) + " GiB";
  function confirm() {
    if (confirmation === "delete" && canDeleteProject(repo, input)) {
      void action.run(async signal => {
        await requestWorker(serverId, "deleteProject", { repo, confirm: input }, signal);
        const ids = projects.sessions.filter(s => s.worker?.serverId === serverId && sameProject(s.worker.repo, repo)).map(s => s.id);
        const current = projects.current;
        if (current?.serverId === serverId && sameProject(current.repo, repo)) ids.push(workerSessionId(current));
        projects.finish(...ids);
        onDelete();
      });
    } else if (confirmation === "clear") {
      void action.run(async signal => {
        await requestWorker(serverId, "clearCache", { repo }, signal);
        setConfirmation(undefined);
        onClear();
      });
    }
  }
  return <article className="worker-project" aria-label={repo}>
    <strong>{repo}</strong>
    <p>{t("projects.sizes", { environment: size(sizes.environment), checkouts: size(sizes.checkouts) })}</p>
    <p>{t("projects.counts", { ...sessions })}</p>
    <label>{t("projects.script")}
      <textarea className="servers-settings-input is-mono" rows={3} disabled={busy}
        spellCheck={false} value={script} aria-invalid={!valid} onChange={e => setScript(e.target.value)} />
    </label>
    {!valid && <p role="alert" className="settings-general-error">{t("projects.invalid", { limit: MAX_SETUP_SCRIPT_BYTES / 1024 })}</p>}
    {row.repoInstall && <p className="settings-option-hint">{t("projects.install")}</p>}
    {confirmation ? <>
      {confirmation === "clear" ? <p>{t("projects.keep")}</p> : <label>
        {t("projects.warning", { repo })}
        <input className="servers-settings-input is-mono" autoComplete="off" spellCheck={false}
          disabled={busy} value={input} onChange={e => setInput(e.target.value)} />
      </label>}
      <div className="settings-action-group">
        <ConfigButton size="small" disabled={busy} onClick={() => {
          setInput(""); setConfirmation(undefined); action.clearError();
        }}>{t("servers.cancel")}</ConfigButton>
        <ConfigButton size="small" variant="danger" onClick={confirm}
          disabled={busy || (confirmation === "delete" && !canDeleteProject(repo, input))}>
          {t(confirmation === "clear" ? "projects.confirmClear" : "projects.confirmDelete")}
        </ConfigButton>
      </div>
    </> : <div className="settings-action-group">
      <ConfigButton size="small" disabled={busy || !valid || script === saved} onClick={() => void action.run(async signal => {
        await requestWorker(serverId, "projectSet", { repo, setup: script || null }, signal);
        setSaved(script);
      })}>{t("servers.save")}</ConfigButton>
      <ConfigButton size="small" disabled={busy} onClick={() => setConfirmation("clear")}>{t("projects.clear")}</ConfigButton>
      <ConfigButton size="small" variant="danger" disabled={busy} onClick={() => setConfirmation("delete")}>{t("projects.delete")}</ConfigButton>
    </div>}
    {action.error && <p role="alert" className="settings-general-error">{t("projects.error")}</p>}
  </article>;
}
