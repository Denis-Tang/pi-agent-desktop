import { createContext, useContext } from "react";
import type { WorkerSessionInfo } from "@/lib/worker-chat";
import type { WorkerSetupState } from "@/lib/worker-projects";
import { useI18n } from "@/hooks/useI18n";
import { interpolateMessage } from "@/lib/i18n/format";
import type { TranslationParams } from "@/lib/i18n/types";

export type ProjectWorker = WorkerSessionInfo & {
  projectsCapable?: boolean;
  finished?: boolean;
  setup?: WorkerSetupState;
};

// The chat bar and composer are siblings. Share the catalogue and immediate
// finish replies so a stale history snapshot cannot re-enable the composer.
export const WorkerProjectContext = createContext<{
  open: (worker: ProjectWorker, resume?: boolean) => void;
  finish: (...ids: string[]) => void;
  sessions: readonly { id: string; worker?: ProjectWorker }[];
  finished: ReadonlySet<string>;
  current?: ProjectWorker;
}>({ open() {}, finish() {}, sessions: [], finished: new Set() });

export const useWorkerProject = () => useContext(WorkerProjectContext);

// Scoped to the Worker UI so this feature does not change the shared locale packs.
const messages = {
  "workerTask.title": ["Cloud Worker", "云开发 Worker", "雲端開發 Worker"],
  "workerTask.description": ["Run tasks and models on your SSH server. Use only trusted code; the Worker is not a sandbox.", "任务和模型在 SSH 服务器上运行。仅使用可信代码；Worker 不是安全沙箱。", "任務和模型在 SSH 伺服器上執行。僅使用可信任的程式碼；Worker 不是安全沙箱。"],
  "workerTask.back": ["Back to project chat", "返回项目会话", "返回專案對話"],
  "workerTask.manage": ["Manage servers", "管理服务器", "管理伺服器"],
  "workerTask.server": ["SSH server", "SSH 服务器", "SSH 伺服器"],
  "workerTask.serversEmpty": ["Enable an SSH server in Settings → Development Servers.", "请在设置 → 开发服务器启用一台 SSH 服务器。", "請在設定 → 開發伺服器啟用一台 SSH 伺服器。"],
  "workerTask.serversError": ["Could not load development servers.", "读取开发服务器失败。", "讀取開發伺服器失敗。"],
  "workerTask.chooseServer": ["Choose an enabled SSH server", "选择一台已启用的 SSH 服务器", "選擇一台已啟用的 SSH 伺服器"],
  "workerTask.loading": ["Loading…", "正在加载…", "正在載入…"],
  "workerTask.offline": ["Server offline. Only locally saved outputs are available.", "服务器离线，仅可查看本机已保存的成果。", "伺服器離線，僅可查看本機已儲存的成果。"],
  "workerTask.offlineView": ["Could not connect to the server. Switched to offline viewing.", "无法连接服务器，已切换为离线查看。", "無法連線至伺服器，已切換為離線檢視。"],
  "workerTask.unreachable": ["Could not connect to the server. Check the task status before retrying.", "无法连接服务器，请先检查任务状态再重试。", "無法連線至伺服器，請先檢查任務狀態再重試。"],
  "workerTask.startUnconfirmed": ["Start receipt unavailable. Check the task list before retrying.", "无法连接服务器，未能确认任务是否已启动。请先检查任务列表再重试。", "無法連線至伺服器，未能確認任務是否已啟動。請先檢查任務清單再重試。"],
  "workerTask.sendUnconfirmed": ["Follow-up receipt unavailable. Check the task status before retrying.", "无法连接服务器，未能确认续聊是否已发送。请先检查任务状态再重试。", "無法連線至伺服器，未能確認後續訊息是否已送出。請先檢查任務狀態再重試。"],
  "workerTask.checking": ["Checking Worker…", "正在检查 Worker…", "正在檢查 Worker…"],
  "workerTask.notInstalled": ["Worker is not installed on this server.", "这台服务器未安装 Worker。", "此伺服器未安裝 Worker。"],
  "workerTask.ready": ["Worker ready", "Worker 已就绪", "Worker 已就緒"],
  "workerTask.ghReady": ["Worker GitHub CLI signed in", "Worker 的 GitHub CLI 已登录", "Worker 的 GitHub CLI 已登入"],
  "workerTask.ghSignIn": ["You can use public repositories without GitHub sign-in. For private repositories, PRs or merges, sign in to gh on the Worker separately.", "未登录 GitHub 也可使用公开仓库。私有仓库、发 PR 或合并需要在 Worker 上单独登录 gh。", "未登入 GitHub 也可使用公開儲存庫。私人儲存庫、建立 PR 或合併需要在 Worker 上另外登入 gh。"],
  "workerTask.modelSignIn": ["Authorize the Worker model in Settings → Development Servers before starting or continuing a task.", "请在设置 → 开发服务器授权 Worker 模型后，再启动或继续任务。", "請在設定 → 開發伺服器授權 Worker 模型後，再啟動或繼續任務。"],
  "workerTask.recheck": ["Recheck Worker", "重新检查 Worker", "重新檢查 Worker"],
  "workerTask.noModels": ["No Worker models available.", "Worker 没有可用模型。", "Worker 沒有可用模型。"],
  "workerTask.requestFailed": ["Could not confirm the Worker response. Check the task list before starting a different task.", "未能确认 Worker 响应。开始其他任务前请先检查任务列表。", "未能確認 Worker 回應。開始其他任務前請先檢查任務清單。"],
  "workerTask.readFailed": ["Could not read Worker data. Try again.", "无法读取 Worker 数据，请重试。", "無法讀取 Worker 資料，請重試。"],
  "workerTask.retry": ["Retry", "重试", "重試"],
  "workerTask.tasks": ["Tasks on this server", "此服务器上的任务", "此伺服器上的任務"],
  "workerTask.refreshList": ["Refresh tasks", "刷新任务列表", "重新整理任務清單"],
  "workerTask.refreshStatus": ["Refresh status", "刷新任务状态", "更新任務狀態"],
  "workerTask.noTasks": ["No saved tasks on this server.", "此服务器还没有任务。", "此伺服器沒有已儲存的任務。"],
  "workerTask.new": ["New Worker task", "新建 Worker 任务", "新增 Worker 任務"],
  "workerTask.taskOption": ["{repo} · {branch} · {state} · {id}", "{repo} · {branch} · {state} · {id}", "{repo} · {branch} · {state} · {id}"],
  "workerTask.repo": ["GitHub repository (owner/repo)", "GitHub 仓库 (owner/repo)", "GitHub 儲存庫 (owner/repo)"],
  "workerTask.base": ["Base branch", "基准分支", "基底分支"],
  "workerTask.branch": ["New working branch (optional)", "新工作分支（可选）", "新工作分支（選填）"],
  "workerTask.model": ["Worker model", "Worker 模型", "Worker 模型"],
  "workerTask.modelChoose": ["Choose model", "选择模型", "選擇模型"],
  "workerTask.prompt": ["Task prompt", "任务提示词", "任務提示詞"],
  "workerTask.start": ["Start task", "启动任务", "啟動任務"],
  "workerTask.state.starting": ["Starting", "正在启动", "正在啟動"],
  "workerTask.state.running": ["Running", "运行中", "執行中"],
  "workerTask.state.completed": ["Completed", "已完成", "已完成"],
  "workerTask.state.failed": ["Failed", "失败", "失敗"],
  "workerTask.state.stopped": ["Stopped", "已停止", "已停止"],
  "workerTask.pending": ["Waiting for Worker…", "正在等待 Worker…", "正在等待 Worker…"],
  "workerTask.stop": ["Stop task", "停止任务", "停止任務"],
  "workerTask.output": ["Task output", "任务输出", "任務輸出"],
  "workerTask.noOutput": ["No output yet.", "当前没有输出。", "目前沒有輸出。"],
  "workerTask.followUp": ["Follow-up prompt", "续聊提示词", "後續提示詞"],
  "workerTask.send": ["Send follow-up", "发送续聊", "傳送後續訊息"],
  "workerTask.metadata": ["Base: {base} · Working branch: {branch} · {model}", "基准：{base} · 工作分支：{branch} · {model}", "基底：{base} · 工作分支：{branch} · {model}"],
  "workerTask.review": ["Review changes", "审查改动", "審查變更"],
  "workerTask.diff": ["Load Diff", "加载 Diff", "載入 Diff"],
  "workerTask.diffEmpty": ["No changes in this Diff.", "这个 Diff 没有改动。", "這個 Diff 沒有變更。"],
  "workerTask.diffScope": ["Reviewed HEAD: {head}", "审查的 HEAD：{head}", "審查的 HEAD：{head}"],
  "workerTask.publishHint": ["Only creating a PR pushes a branch. Merging is a separate action.", "仅在创建 PR 时推送分支；合并需单独操作。", "僅在建立 PR 時推送分支；合併需另外操作。"],
  "workerTask.prTitle": ["PR title", "PR 标题", "PR 標題"],
  "workerTask.prBody": ["PR description (optional)", "PR 描述（可选）", "PR 說明（選填）"],
  "workerTask.prBranch": ["New branch for PR", "用于 PR 的新分支", "用於 PR 的新分支"],
  "workerTask.detached": ["Detached HEAD", "未检出工作分支", "未簽出工作分支"],
  "workerTask.manualBranchHint": ["Ask the agent to switch to a working branch, then load the diff again.", "请让 Agent 切换到工作分支，再重新加载 Diff。", "請讓 Agent 切換到工作分支，再重新載入 Diff。"],
  "workerTask.createPR": ["Push branch & create PR", "推送分支并创建 PR", "推送分支並建立 PR"],
  "workerTask.refreshPR": ["Refresh PR status", "刷新 PR 状态", "更新 PR 狀態"],
  "workerTask.prNone": ["No PR for this task.", "此任务还没有 PR。", "此任務還沒有 PR。"],
  "workerTask.prNumber": ["PR #{number}", "PR #{number}", "PR #{number}"],
  "workerTask.prHead": ["PR HEAD: {head}", "PR HEAD：{head}", "PR HEAD：{head}"],
  "workerTask.pr.open": ["Open", "开放", "開啟"],
  "workerTask.pr.closed": ["Closed", "已关闭", "已關閉"],
  "workerTask.pr.merged": ["Merged", "已合并", "已合併"],
  "workerTask.merge": ["Merge PR #{number}", "合并 PR #{number}", "合併 PR #{number}"],
  "workerTask.mergeHint": ["To merge the loaded PR, use its merge button or enter /merge or 合并 PR #123 with the matching number.", "请使用合并按钮，或输入 /merge 或“合并 PR #123”（编号需匹配当前 PR）。", "請使用合併按鈕，或輸入 /merge 或「合併 PR #123」（編號需符合目前 PR）。"],
  "workerTask.mergeBlocked": ["Merge was not sent to the agent. An exact command and the matching open PR in this task are required.", "未将合并指令发送给 Agent。仅接受精确指令，且必须匹配当前任务的开放 PR。", "未將合併指令傳給 Agent。僅接受精確指令，且必須符合目前任務的開啟 PR。"],
  "workerTask.prChanged": ["The PR or its HEAD changed. Nothing was merged. Check the current PR before trying again.", "PR 或其 HEAD 已变化，未合并。请核对当前 PR 后再试。", "PR 或其 HEAD 已變更，未合併。請核對目前 PR 後再試。"],
} as const;

export type WorkerTaskText = (key: keyof typeof messages, params?: TranslationParams) => string;

export function useWorkerTaskText(): WorkerTaskText {
  const { locale } = useI18n();
  const index = locale === "zh-CN" ? 1 : locale === "zh-TW" ? 2 : 0;
  return (key, params) => interpolateMessage(messages[key][index], params);
}
