# 独立 Worker 与原生 Debian 远程任务

## 独立 Worker（不依赖下方 Windows 控制器）

- 仅用于本人管理的可信 Linux 账号和可信仓库。前提：SSH 主机密钥已经核对、可无交互登录，Node ≥22.19、npm、Git、`flock`、`/proc` 可用。设置 → 开发服务器 → 保存并启用 SSH 别名 → 部署 Worker。部署用锁文件安装依赖，在 `~/.pi-worker` 原子切换 `current`，重新部署不覆盖任务和登录。首次安装缺少 `gh` 时尝试下载校验过的 Linux x64/arm64 版到私有 `bin/`，需 curl、tar、sha256sum。若下载失败，仍可用公开仓库，请自行安装 GitHub CLI。
- 检测 Worker → 连接 ChatGPT。用浏览器授权，在设置页粘贴最终回调地址（不要发到会话）。这是节点独立的 OAuth 注册和刷新会话，不复制本地登录。GitHub 是另一次授权：在服务器用户的终端运行 `PATH="$HOME/.pi-worker/bin:$PATH" gh auth login --hostname github.com --git-protocol https --web`。私有仓库和发布需要相应权限。GitHub 与模型授权都由节点保管，目录隔离和命令限制不是同 UID 沙箱。
- 新建会话 → 工作位置 → 远程（有多台服务器时再选一台）→ 项目 → GitHub 仓库。选择最近用过的仓库或搜索，默认从「仓库默认」分支开始。模型来自所选服务器，按服务器记住上次选择。任务按服务器保存和重新打开，不通过本机 AgentSession。后台执行由独立 Node 进程负责，电脑可离线，服务器必须保持运行。进程被杀不会自动重放任务。任务状态展示最近输出，完整 SDK 会话保留于节点。
- **Worker 0.5.0 发布**。基准分支留空使用仓库默认分支，工作分支留空自动命名。对话中说「提 PR」即可推送改动并创建或更新指向基准分支的 PR。另行要求「合并吧」时检查 PR head 的 CI，合并后仍可继续会话。也可在任务空闲时审查 Diff 后用按钮发布和合并。远端结果不明时先刷新 PR 状态，避免重复操作。详见[对话发布与合并](cloud-workspaces.md#worker-050-对话发布与合并)。
- 通信只通过 SSH 标准输入输出，不开公网端口。`app/api/cloud/worker/route.ts` 仅接收本地显式请求；`lib/worker-ssh.ts` 固定部署文件和远端命令。`worker/main.mjs` 分派任务、授权及 Git 操作。任务操作用 `flock` 串行化，读取不可变成果的两个 RPC 不取任务锁。
- **手机换了局域网地址**。在设置 → 开发服务器点「测试连接」或「检测 Worker」。若原地址连接失败，且 SSH 别名的 HostName 是与电脑同 /24 的私有 IPv4，已配置稳定的 HostKeyAlias 和对应的可信主机密钥，Worker 会在该网段尝试原端口，约 15 秒内查找并验证服务器。成功后显示新地址，后续请求和下载优先复用它，无需改 SSH 配置。跨网段、换端口或缺少 HostKeyAlias 时请手动检查连接配置。认证或主机密钥验证失败时停止，请先核实身份，不要关闭严格校验。旧版 Windows 控制器的检查仍独立执行。详见[局域网地址变化](cloud-workspaces.md#局域网地址变化)。
- **Worker 0.2.0 成果交付**。模型可用 `deliver_outputs` 每次登记 1–100 个仓库相对路径，写入 `runs/<runKey>/declared.json`。已就绪的工作副本在本轮完成或失败后，合并登记项、本轮修改的可预览文件和指定输出目录中的忽略文件，补齐 glTF 的本地资源。停止的轮次不打包。打包失败仅在 `progress.json` 记下 `deliveryError`，保留原任务结果。
- `worker/deliver.mjs` 校验路径和链接、检查空间、复制并计算 SHA-256，跳过与上一份清单同路径同内容的文件，最后原子写入 `tasks/<id>/deliveries/<deliveryId>/manifest.json`。`deliveries` 返回最近 50 份有效清单，`deliveryRead` 只读清单内的快照文件，首行给出完整大小和摘要，随后从请求偏移发送原始字节。大小限制、排除规则和帧格式见 [P1 成果回收](cloud-workspaces.md#p1-成果回收本阶段施工范围)。
- **每次 SSH 都启动并销毁 PRoot 的设备**：仅 `detached` 不足以保活。需在外层宿主常驻启动 `worker/bridge.mjs`，它仅通过私有 Unix socket 接收请求。荣耀手机上 bridge 由 Termux 的 runit 服务 `honor-pi-bridge` 托管（2026-12-18 起，脚本在 `D:\荣耀手机开发\server-tuning\honor-pi-bridge-run`），与 `honor-sshd` 一起由 Termux:Boot 开机拉起；两次无人干预重启实测约 51 秒 SSH 可用、59 秒 Worker 可用，日志在 Termux `~/.local/var/pi-bridge.log`。服务用阻塞的 `flock -o bridge.lock`，与手动启动的 bridge 不会重复。只有 Android 强停 Termux 等情况才需要手动执行下面的旧命令。普通 Linux 无需此步骤。不要在有任务执行时重启服务。

```sh
ssh -T honor-fast 'nohup setsid proot-distro login --user dev debian -- sh -lc "umask 077; cd ~/.pi-worker && exec flock -n -o bridge.lock node current/bridge.mjs --serve" </dev/null >/dev/null 2>&1 &'
```

验证：`node --experimental-strip-types --test worker/*.test.mjs app/api/cloud/worker/route.test.mjs components/ComposerWorkLocation.worker.test.mjs`。OAuth、推理和 GitHub 写操作使用测试替身；真机授权、真实模型调用和发布需单独验证。

## 原生 Debian 远程任务（旧入口）

## 使用

1. Windows 需有 Python 3.11+、Git、已登录的 GitHub CLI、OpenSSH 和已配对的 `honor-dev`。控制器 `cloud.py` 与 `github_source.py` 一起留在电脑上；启动桌面端前须将 `PI_WEB_CLOUD_CONTROLLER` 设为可信 `cloud.py` 的绝对路径。安装包不分发控制器或个人配置。使用支持模板过滤的控制器时，任务快照会省略普通文件 `.env.example`，导出补丁不会因此删除原仓库的模板。
2. 在设置 → 开发服务器添加或启用 `honor-dev`，测试 SSH、Worker、VPN 和 Debian。仅本机可创建和管理任务。Docker、其他主机执行和打开远程已有目录尚未接通。
3. 从侧栏打开已有的 Debian 会话。新建会话的远程入口已切换到独立 Worker，不再选择 Debian 运行时。仅使用可信代码：Debian 各任务有单独源码和任务目录，但共享系统用户；shell 不是容器沙箱。不要在提示、命令或源码中包含凭据。
4. 回到原会话继续同一任务。任务栏可暂停、恢复和导出补丁；暂停尝试保存检查点，失败时单独导出。补丁保存在 Windows 控制器的任务目录，界面显示路径。先确认基线，在干净工作树审阅并 `git apply --check`。不会自动应用、推送、清理任务或迁移已有本地会话。删除会话前先保存补丁和任务 ID。

## 云端 Swarm

- 在已有且空闲的 Debian 主会话里输入 `/swarm <任务>`，例如 `/swarm 分别检查前后端接口，由 verifier 复核，最后跑测试`。主模型决定如何拆分工作；`remote_swarm_run` 一次可并行派发多个具名成员。成员继承主模型，在独立会话中使用同一份远程文件，主代理负责运行远程 shell、测试和汇总。不要让多个成员同时改同一文件。开启团队会增加模型用量。
- 输入 `/swarm board`、按 Alt+S 或点击留言板查看分工、状态和公开消息。点击成员名或在左侧展开云朵会话可查看成员记录。团队通过 `remote_swarm_board` 留言，`@名字` 或 `@all` 可以唤醒已完成本轮工作的成员，空闲时不轮询模型。成员不能递归组队，也不能直接接受用户输入。
- 目前团队只在这轮请求内存活，最多 4 名成员、每人 3 轮任务、每轮 10 个模型回合，团队最长 10 分钟。主会话停止时取消团队；已派发的远程命令可能稍后才退出。实时板保存在桌面端进程，重启后从历史会话查看记录，不会恢复正在运行的团队。成员推理并行，远程工具按任务排队，不同任务的队列独立。

## 边界与恢复

- 模型调用和会话历史留在电脑。`cloud-session-policy.ts` 普通请求仅启用七个 `remote_*` SDK 工具。显式 `/swarm` 才给主会话临时启用团队工具，成员仅有六个远程文件工具和当次团队留言板。不会加载本地扩展、MCP、子代理配置或本地上下文。仅扩展提供的模型不可用。`cloud-tools.ts` 通过 `cloud-task.ts` 在 Debian 执行；文件工具使用相对路径，不跟随链接。远程 shell 退出非零不会在本机重试。
- `cloud-workspaces/<task>` 是 Agent 目录中的空占位目录，不是镜像。任务元数据在 `pi-web/cloud-tasks`，首发回执在 `pi-web/cloud-submissions`；均为本机数据，勿提交或手工重命名。SDK 以服务端会话头的 cwd 恢复，不接受前端指定已有任务 ID。不要删除占位目录或绑定来尝试解除远程限制。
- 同一次首发在同一标签页按设备、仓库和分支复用请求号。响应丢失请先查看侧栏；重试可找回已打开的会话。若控制器返回未确认的任务 ID，请先核对节点状态和改动，再明确恢复。无法确认是否创建且没有任务 ID 时，请核对 Worker 任务列表，切勿盲目重复创建。
- 停止等待不能证明已派发的操作停止。工具单次执行受 Worker 180 秒上限约束；控制器持锁期间不要重复操作。断线时先核实远端状态。任务工具输出和命令长度有限，读取大文件按行分页。原生会话不支持本地终端、文件上传、工具切换或分叉共享同一副本。

## 验收

- `node --experimental-strip-types --test lib/cloud*.test.mjs lib/rpc-manager-cloud.integration.test.mjs app/api/cloud/status/route.test.mjs`：临时目录、模拟控制器、真实 SDK 和测试模型，覆盖隔离、首发重试、恢复和补丁回收。
- `node e2e/work-location.mjs`：模拟 API 的桌面/窄屏交互，不创建真实任务。
- `node e2e/cloud-debian-tools.mjs --honor-dev`：显式通过 SSH 在手机临时目录验证七个工具及链接保护；不经过 Worker，不上传真实仓库。
- 真仓库验收需用户指定可信仓库和分支。新建两次后确认任务 ID 不同、用例互不影响，重启桌面后接续原会话，验证暂停期间拒绝执行、恢复、导出以及本地 `git apply --check`。不要把上面的分层测试当作安装包或真仓库验收。
