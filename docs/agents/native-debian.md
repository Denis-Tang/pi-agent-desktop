# 原生 Debian 远程任务

## 使用

1. Windows 需有 Python 3.11+、Git、已登录的 GitHub CLI、OpenSSH 和已配对的 `honor-dev`。控制器 `cloud.py` 与 `github_source.py` 一起留在电脑上；启动桌面端前须将 `PI_WEB_CLOUD_CONTROLLER` 设为可信 `cloud.py` 的绝对路径。安装包不分发控制器或个人配置。使用支持模板过滤的控制器时，任务快照会省略普通文件 `.env.example`，导出补丁不会因此删除原仓库的模板。
2. 在设置 → 开发服务器添加或启用 `honor-dev`，测试 SSH、Worker、VPN 和 Debian。仅本机可创建和管理任务。Docker、其他主机执行和打开远程已有目录尚未接通。
3. 在新项目会话里选设备 → 从 GitHub 开发 → 仓库 → 分支，明确选择 Debian 和模型后发送。仅使用可信代码：Debian 各任务有单独源码和任务目录，但共享系统用户；shell 不是容器沙箱。不要在提示、命令或源码中包含凭据。
4. 回到原会话继续同一任务。任务栏可暂停、恢复和导出补丁；暂停尝试保存检查点，失败时单独导出。补丁保存在 Windows 控制器的任务目录，界面显示路径。先确认基线，在干净工作树审阅并 `git apply --check`。不会自动应用、推送、清理任务或迁移已有本地会话。删除会话前先保存补丁和任务 ID。

## 边界与恢复

- 模型调用和会话历史留在电脑。`cloud-session-policy.ts` 只注册七个 `remote_*` SDK 工具，默认不加载扩展、MCP、子代理和本地上下文。仅扩展提供的模型不可用。`cloud-tools.ts` 通过 `cloud-task.ts` 在 Debian 执行；文件工具使用相对路径，不跟随链接。远程 shell 退出非零不会在本机重试。
- `cloud-workspaces/<task>` 是 Agent 目录中的空占位目录，不是镜像。任务元数据在 `pi-web/cloud-tasks`，首发回执在 `pi-web/cloud-submissions`；均为本机数据，勿提交或手工重命名。SDK 以服务端会话头的 cwd 恢复，不接受前端指定已有任务 ID。不要删除占位目录或绑定来尝试解除远程限制。
- 同一次首发在同一标签页按设备、仓库和分支复用请求号。响应丢失请先查看侧栏；重试可找回已打开的会话。若控制器返回未确认的任务 ID，请先核对节点状态和改动，再明确恢复。无法确认是否创建且没有任务 ID 时，请核对 Worker 任务列表，切勿盲目重复创建。
- 停止等待不能证明已派发的操作停止。工具单次执行受 Worker 180 秒上限约束；控制器持锁期间不要重复操作。断线时先核实远端状态。任务工具输出和命令长度有限，读取大文件按行分页。原生会话不支持本地终端、文件上传、工具切换或分叉共享同一副本。

## 验收

- `node --experimental-strip-types --test lib/cloud*.test.mjs lib/rpc-manager-cloud.integration.test.mjs app/api/cloud/status/route.test.mjs`：临时目录、模拟控制器、真实 SDK 和测试模型，覆盖隔离、首发重试、恢复和补丁回收。
- `node e2e/work-location.mjs`：模拟 API 的桌面/窄屏交互，不创建真实任务。
- `node e2e/cloud-debian-tools.mjs --honor-dev`：显式通过 SSH 在手机临时目录验证七个工具及链接保护；不经过 Worker，不上传真实仓库。
- 真仓库验收需用户指定可信仓库和分支。新建两次后确认任务 ID 不同、用例互不影响，重启桌面后接续原会话，验证暂停期间拒绝执行、恢复、导出以及本地 `git apply --check`。不要把上面的分层测试当作安装包或真仓库验收。
