import { useEffect, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";

type Action = "pause" | "resume" | "export";
type Task = { task: string; repo: string; base: string; paused: boolean; executing?: boolean; patch?: string; warning?: boolean };

async function request(id: string, signal?: AbortSignal, action?: Action): Promise<Task> {
  const response = await fetch(`/api/cloud/sessions/${encodeURIComponent(id)}`, {
    method: action ? "POST" : "GET", signal, cache: "no-store",
    headers: { "X-Pi-Cloud": "status", ...(action ? { "Content-Type": "application/json" } : {}) },
    body: action ? JSON.stringify({ action }) : undefined,
  });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

export function CloudTaskBar({ id, running, children }: { id: string; running: boolean; children: ReactNode }) {
  const { t } = useI18n();
  const [task, setTask] = useState<Task>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [empty, setEmpty] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const data = await request(id, controller.signal);
        if (controller.signal.aborted) return;
        setTask(data);
        setFailed(false);
        if (!running && data.executing) timer = setTimeout(refresh, 1500);
      } catch { if (!controller.signal.aborted) setFailed(true); }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [id, running]);

  async function act(action?: Action) {
    if (pending || running) return;
    setPending(true);
    setFailed(false);
    setEmpty(false);
    try {
      const result = await request(id, undefined, action);
      setTask(result);
      setEmpty(action === "export" && !result.patch);
    } catch { setFailed(true); }
    finally { setPending(false); }
  }

  return <>
    <div className="mx-auto flex w-full flex-wrap items-center gap-2 px-4 py-1 text-xs" style={{ maxWidth: "var(--chat-content-max-width, 820px)", color: "var(--text-muted)" }}>
      <span className="min-w-0 flex-1 truncate" title={task?.task}>
        Debian · {task ? `${task.repo} · ${task.base}` : t("chat.cloudChecking")}
      </span>
      {failed ? <button type="button" disabled={pending || running} onClick={() => void act()}>{t("chat.cloudRetry")}</button>
        : task && !task.executing && <>
          <button type="button" disabled={pending || running} onClick={() => void act(task.paused ? "resume" : "pause")}>
            {t(task.paused ? "chat.cloudResume" : "chat.cloudPause")}
          </button>
          <button type="button" disabled={pending || running} onClick={() => void act("export")}>{t("chat.cloudExport")}</button>
        </>}
      <div role="status" className="empty:hidden w-full select-text break-all">
        {pending ? t("chat.cloudChecking") : failed ? t("chat.cloudActionFailed") : !running && task?.executing ? t("chat.cloudInFlight") : task?.warning ? t("chat.cloudCheckpointFailed") : empty ? t("chat.cloudUnchanged") : task?.patch}
      </div>
    </div>
    <div inert={!running && (pending || failed || !task || task.paused || task.executing)}>{children}</div>
  </>;
}
