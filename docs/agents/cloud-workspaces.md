# 云开发：云项目、会话与成果交付（总设计）

本文是云开发的目标架构和分阶段约定。实现以 `worker/*` 独立 Worker 为唯一的新执行路径；旧的「原生 Debian 任务」见 [native-debian.md](native-debian.md)，冻结功能、只保留旧会话。

## 用户工作流（验收的最终依据）

1. 新建会话，工作位置切到远程，选服务器和 GitHub 仓库。
2. 在会话里让 Agent 开新分支、开发。电脑关机或退出 Pi，服务器上照常继续。
3. **在本机预览和审计成果**：图片、音频、视频、3D 模型（Three.js 场景、GLB/glTF），以后还有 Remotion、Blender 的产出。成果必须可靠地落到本机磁盘，服务器离线也能看。
4. 满意后让 Agent 提 PR；CI 通过后让它合并到 main；用户自己在 Windows 发版（签名材料永不上传）。

用户只需要理解四个概念：**服务器、云项目、会话、成果**。SSH 别名、PRoot、bridge 等细节不出现在日常界面。

## 数据模型

```text
Server 开发服务器（设置 → 开发服务器，按 SSH 别名保存）
└── CloudProject 云项目 = 服务器 + GitHub 仓库（与本地项目分开显示）
    ├── Environment 持久开发环境：工具目录、npm/pip/uv/cargo 等缓存（跟随项目长期保留）
    └── Session 会话 = 一个分支 + 一份独立工作副本（git worktree）+ 一段 SDK 对话
        ├── Run 每次发送的一轮执行
        └── Delivery 一次成果交付（不可变快照）
```

- **每个会话一份独立工作副本**（用户决定）。依赖安装靠项目级持久缓存加速；工作副本内的 `node_modules`、`.venv` 随工作副本保留。
- **持久的只有缓存和工具目录，不是 HOME。** 每轮运行仍用临时 HOME/TMP（`worker/run.mjs` 现有设计），通过 `npm_config_cache`、`PIP_CACHE_DIR`、`UV_CACHE_DIR`、`CARGO_HOME`、项目 `tools/bin` 加入 PATH 等方式把缓存指到项目环境目录。模型授权和 GitHub 授权永远不进入工具环境。
- 清理：归档会话只隐藏；「结束这项工作」在确认分支已推送或已合并、没有未提交修改后删除工作副本；删除云项目需要用户明确确认；本地已下载成果单独清理，默认长期保留。

### 服务器目录（`~/.pi-worker`）

```text
current/  agent/  bin/                 现有：程序、节点授权、gh
tasks/<taskId>/                         P1–P2：现有任务（= 未来的会话）
  task.json  checkout.json  session.jsonl  repo/  runs/<runKey>/
  deliveries/<deliveryId>/manifest.json + files/<相对路径>     ← P1 新增
projects/<projectId>/                   P3 新增
  project.json  mirror.git  environment/{tools,cache,data,setup.json}
  sessions/<sessionId>/{worktree/, session.jsonl, runs/, deliveries/}
```

P3 引入 `projects/` 时，`tasks/<id>` 作为旧任务继续可读；用户明确选择后才迁移。注意 `worker/git.mjs` 的 `checkedRepo()` 要求 `.git` 是目录，linked worktree 的 `.git` 是文件，P3 要一并调整。

### 本机目录（`<AgentDir>/pi-web/cloud/`）

```text
<serverId>/sessions/<taskId>/
  task.json                              仅缓存任务摘要，供离线选择
  deliveries/<deliveryId>/manifest.json   服务器清单的本地副本
  deliveries/<deliveryId>/state.json      每个文件的本地状态
  deliveries/<deliveryId>/files/<相对路径>  校验通过后原子移入
  transfers/<sha256>.part                 下载中的临时文件（断点续传）
```

`<taskId>` 在 P3 起就是会话 ID，所以这个布局向后兼容。该目录**不**加入通用文件访问白名单（`lib/file-access.ts`），只通过专用路由读取。

## P1 成果回收（本阶段施工范围）

目标：Worker 一轮结束后生成成果快照，桌面端自动下载到本机、校验、预览；服务器关掉之后已下载的成果照样能看能听。界面先挂在现有 Worker 任务详情（`components/WorkerTaskDetail.tsx`）里，P2 再搬进正式聊天。

### 1. 哪些文件算成果

`worker/deliver.mjs` 是规则的唯一来源，桌面端 `lib/cloud-delivery.ts` 的常量必须与之一致（有契约测试）。

- **Agent 主动声明**：Worker 给模型增加工具 `deliver_outputs({ title?, items: [{ path, title? }] })`。路径过 `guardPath()` 同等检查（仓库内、非链接、`nlink === 1`、非凭据路径、不在 `.git`）。声明记录到 `runs/<runKey>/declared.json`，工具立即返回「已登记，本轮结束后打包」。系统提示（`policy`）追加一句：给用户看的产出（图片、音频、视频、模型、构建好的演示）用该工具登记。
- **自动发现**：本轮开始时间之后修改过的文件，来源于
  - `git status --porcelain=v1 -z --untracked-files=all`（相对 HEAD 的新增、修改、未跟踪文件）；
  - 被忽略但位于常见输出目录的文件：`dist build out output outputs renders exports public/generated`（`git ls-files -o -i --exclude-standard -z -- <dirs>`）。
  只保留可预览类型（下表）；其他类型只有声明时才交付（类型记为 `other`）。
- **类型**（按扩展名，小写）：
  - `image`：png jpg jpeg webp gif avif svg
  - `audio`：mp3 wav ogg oga flac m4a aac opus
  - `video`：mp4 webm mov m4v
  - `model`：glb gltf（≤ 64 MiB 的 `.gltf` 自动带上其 JSON 中引用的仓库内相对 `uri`，包括 `.bin` 和贴图。超过该大小或解析异常只跳过关联发现，模型文件照常交付）
  - `document`：pdf
- **排除**：`.git/`、`node_modules/`、`.venv/`、`__pycache__/`、`.env*`、与 `run.mjs` 中 `credentialPath` 相同的凭据规则、符号链接、硬链接、非普通文件。
- **大小**：单文件上限 2 GiB（超出记为 skipped）；≤ 200 MiB 的自动下载，200 MiB–2 GiB 的标记 `auto: false`，由用户点击下载。单次交付最多 500 个文件、合计 4 GiB；创建快照前检查剩余空间，至少保留 1 GiB。
- **去重**：与本任务上一次交付按路径和 sha256 比较。glTF 与发现的关联文件作为一组，任一成员有变化就交付整组，全部相同则跳过整组。其余文件逐个去重。

### 2. 交付快照与清单（服务器）

一轮结束（`completed` 或 `failed`，且工作副本存在）时，有声明或有自动候选则生成交付：文件**复制**（不是硬链接）到 `deliveries/<deliveryId>/files/`，再原子写 `manifest.json`。快照一旦写入不可修改。解析 glTF 和复制前用 `O_RDONLY | O_NOFOLLOW` 打开源文件，核对描述符和 `lstat` 的 dev、ino、nlink、size。复制时从该描述符流式读取并计算 SHA-256，目标以 `wx` 独占创建。只有跳过记录时也写清单，`items` 为 `[]`。

```jsonc
{
  "version": 1,
  "id": "<uuid>",
  "taskId": "<uuid>",
  "runKey": "<uuid>",
  "createdAt": "2026-12-18T08:00:00.000Z",
  "title": "森林地图第三版",            // 来自声明，可缺省
  "source": { "branch": "feat/x", "head": "<commit sha>", "dirty": true },
  "items": [
    { "path": "preview/map.png", "type": "image", "size": 123, "sha256": "<hex>",
      "origin": "declared", "auto": true, "title": "地图预览" }
  ],
  "skipped": [ { "path": "big.mov", "reason": "too-large" } ], // too-large | excluded | limit | unsupported
  "skippedMore": 12                   // skipped 最多 500 条，超出部分的数量，可省略
}
```

`source.branch` 取交付时 `git symbolic-ref --short -q HEAD` 的当前分支，分离头指针时记为 `HEAD`。`source.head` 保留提交 SHA。P5 用它提示「预览对应的是旧版本代码」。

### 3. Worker RPC（`worker/main.mjs`，版本升到 0.2.0）

- `deliveries { id, cursor? }` → `{ deliveries: Manifest[], next?: string }`，最新在前，同一时间按 ID 降序。每页含外层 JSON 的 UTF-8 响应小于 3 MiB。桌面端将不透明的 `next` 原样作为下一页 `cursor`，直到没有 `next` 或累计取到 50 份。不取任务锁（快照不可变）。
- `deliveryRead { id, deliveryId, path, offset }` → **二进制帧**：第一行是 JSON 头 `{"ok":true,"size":N,"sha256":"…"}\n`，随后是从 `offset` 开始的原始字节；出错时只输出一行 `{"error":"…"}\n`。`path` 必须是该清单 `items` 里的路径，读取前再做链接和 `nlink` 检查。
- 旧桌面端碰到 0.2.0 Worker 不受影响；新桌面端碰到 0.1.0 Worker（返回 `Invalid worker operation`）时显示「需要更新 Worker」，不当作错误重试。

### 4. SSH 传输（`lib/worker-ssh.ts`）

- 现有 `workerSSH()`（`execFile`、单次 JSON、4 MiB）只用于控制请求，`deliveries` 走它。
- 新增 `workerReadStream()`：`spawn` 同样的 ssh 参数，stdin 写请求 JSON，先核对帧头的完整 `size`、`sha256` 与本地清单，不符立即中止并删除 `.part`，核对通过才写入目标文件句柄；支持 `AbortSignal`；不设总超时，改为空闲超时（60 秒没有数据就中止）。不取任务 `flock`，以免挡住「停止」。经 bridge 转发时，客户端提前关闭或出错，bridge 销毁子进程 stdout 并终止该子进程。
- `validWorkerRequest()` 增加两个动作；`deliveryId` 必须是 UUID，`path` 必须是规范化的相对 POSIX 路径（无 `..`、无反斜杠、无盘符、无控制字符），`offset` 为非负安全整数。

#### 局域网地址变化

- 服务器仍只保存 SSH 别名。`lib/cloud-hosts.ts` 为 Worker 控制请求、安装和成果流优先选用上次验证的地址。仅当 SSH 以 255 退出、没有返回数据，且明确报告连接被拒、超时、路由不可达或握手前断开时才恢复。缓存地址失联先移除记录，再试原配置。认证失败、主机密钥异常、普通断线或收到部分结果后均停止，避免重放已经执行的操作。
- 通过同一过滤环境运行 `ssh -G <别名>`。仅当 HostName 是与本机某个 IPv4 接口同 /24 的 RFC 1918 地址、Port 有效且设置了 HostKeyAlias 时允许改用其他地址。缓存也要重新满足这些条件且端口一致。域名、IPv6、其他网段和公网地址不查找。
- 同一服务器的请求共用一次查找。Node 只尝试此 /24 的原端口，跳过本机、网络地址、广播地址和刚失败的地址。同时最多 16 个候选，TCP 超时 450 毫秒，整次查找约 15 秒（原 SSH 连接和最终 RPC 另计）。端口开放后，用原 SSH 别名和加固参数，仅覆盖 `-oHostName=<严格校验的 IPv4>`，先发只读 Worker probe。OpenSSH 必须按原 HostKeyAlias 验证已知密钥并成功登录。候选验证失败就跳过。
- 验证成功后原子写入 `<AgentDir>/pi-web/cloud-hosts.json`，按 serverId 保存 `{ address, port, verifiedAt }`。每次 RPC 仍由 OpenSSH 严格验密钥，不改 SSH 配置或 known_hosts。设置页「测试连接」先探测 Worker，再检查旧任务助手等状态。Windows 的旧控制器仍独立管理连接。
- `POST /api/cloud/worker` 在使用验证过的新地址时返回 `rediscoveredAddress`。HTTP 502 的 `sshIssue` 为 `host-key`（主机密钥验证失败）或 `missing-alias`（缺少 HostKeyAlias）时可显示对应提示。接口不返回 SSH 诊断原文。

### 5. 本机同步（`lib/cloud-delivery-sync.ts`）

- 单飞：同一 `serverId:taskId` 同时只跑一次同步，已读到列表后到达的请求合并为本轮结束后的一次重新拉取；每台服务器同时只下载一个文件（手机带宽和 CPU 有限）。状态登记在 `globalThis.__piCloudDeliverySync`（与其他注册表一样，扛得住热重载）。
- 流程：拉取清单 → 写本地 `manifest.json` → 对每个 `auto` 文件：本机已有同 sha256 的已保存文件就本地复制。副本校验失败则本轮弃用该来源，保留用户文件并改走 SSH。没有可用副本时下载到 `transfers/<sha256>.part`（已有部分则从其大小续传）→ 校验大小和 sha256 → 原子 `rename` 到 `files/<path>` → 更新 `state.json`。校验失败删除 `.part`，状态记为 `failed`，不影响同一交付的其他文件和以前的版本。
- 每次写入 `manifest.json` 或 `state.json` 前重新检查交付目录链，遇到链接或目录异常停止写入。若原子移入后、状态写入前中断，离线读取时也核对未标记保存的最终文件，大小和 SHA-256 正确即恢复 `saved`。记住校验结果，避免轮询重复计算。
- 每个文件的状态：`remote`（云端已生成，未下载）/ `downloading`（含已下载字节）/ `saved` / `failed` / `manual`（大文件，等用户点击）。界面据此显示「云端已生成 / 正在下载 / 已保存到本机 / 下载失败 / 较大，点击下载」。
- 服务器离线时，已保存的成果照常可读；列表显示「服务器离线，上次同步于 …」。

### 6. 本机 API

- 列出或更新任务后，桌面端调用 `POST /api/cloud/deliveries`，请求体为 `{ serverId, action: "remember", tasks: [{ id, repo, base, branch, model, state }] }`。只接受这六个摘要字段，校验后由本机补充 ISO 时间 `updatedAt`，原子写入对应会话的 `task.json`。不缓存输出、提示词或错误。
- `GET /api/cloud/deliveries?serverId`（不带 taskId）返回 `{ tasks: [...] }`，只读取该服务器的本地摘要，最近更新在前。上述接口同样要求 `isCloudRequest()` 和已启用的服务器。
- `GET /api/cloud/deliveries?serverId&taskId` → 合并后的交付列表（清单 + 本地状态 + 同步是否进行中）。仅接受 `isCloudRequest()`。服务器离线时返回本地缓存并标记 `offline: true`。
- `POST /api/cloud/deliveries` `{ serverId, taskId, action: "sync" | "download" | "reveal", deliveryId?, path? }`：`sync` 后台开始同步并立即返回；`download` 下载指定的 `auto: false` 文件（`manual` 或 `failed` 时可点击）；`reveal` 用 `lib/open-in-file-manager.ts` 在资源管理器打开该交付目录（硬规则：Windows 只用 `explorer.exe`）。
- `GET /api/cloud/deliveries/file?serverId&taskId&deliveryId&path`：只读出 `saved` 状态、实际路径仍在该交付 `files/` 下的文件；支持 HTTP Range；MIME 只来自上面的类型白名单（其他类型以下载方式返回）；加 `X-Content-Type-Options: nosniff`；SVG 加 `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`。不经过 `/api/files`，也不扩大它的白名单。

### 7. 界面

- Worker 列表或探测失败时，任务选择器回退到本地摘要。详情提示服务器离线，保留本机预览和打开文件夹，不调用远端状态、同步、下载或其他远端操作。
- `components/CloudDeliveries.tsx`：放在 `WorkerTaskDetail` 的输出区下面。按交付分组（标题、时间、文件数），每个文件一行：名称、类型、大小、状态；点击已保存的文件在面板内预览；「打开所在文件夹」。任务从运行变为结束、或打开详情时自动触发一次 `sync`；下载中每 1 秒刷新一次。按语言显示跳过路径、四类原因和额外跳过数量，支持仅含跳过记录的清单。
- 预览：图片用 `<img>`，音频 `<audio controls>`，视频 `<video controls>`，PDF 用现有文档预览方式或下载；模型用 `components/ModelPreview.tsx`。
- `components/ModelPreview.tsx`：动态 `import("three")` 和 `three/examples/jsm` 的 `GLTFLoader`、`OrbitControls`；加载 glb；加载 gltf 时用 `LoadingManager.setURLModifier` 把相对 `uri` 映射到成果文件路由；自动取景、可旋转缩放、有动画就播放第一段；离开时释放 WebGL 资源。不从任何 CDN 加载。
- 样式只写在 `app/native-theme.css`；任何菜单和选项用 `.app-menu` / `AppSelect`；文案用 i18n 键 `cloudDelivery.*`，三种语言都补齐；所有动画用非线性缓动并尊重「减少动态效果」。

### 8. P1 验收

- 单元和集成测试（Node test runner）：发现规则、排除和链接防护、大小分级、gltf 关联文件、去重、快照不可变、清单校验、二进制帧和续传偏移、路径不在清单时拒绝、sha 不符不落盘、单飞、离线读取、路由仅本机可用、Range、MIME 白名单、路径穿越、契约常量一致。
- 浏览器验收：用模拟接口打开任务详情，图片、音频、视频、GLB 都能在面板中预览，并截图回读（桌面和窄窗口、深浅两种主题）。另在所有 Worker 请求失败的情况下重新加载页面，选择缓存任务并预览已保存图片。
- 真机验收（另行进行，需要用户同意部署）：手机部署 Worker 0.2.0，让 Agent 生成一张图、一段音频、一个 GLB；关闭手机上的 Worker 后，本机照样能预览。

## 后续阶段（只定方向，具体约定到时补充）

| 阶段 | 内容 | 验收 |
|---|---|---|
| P2 正式云聊天 | 会话来源 `SessionSource = local \| worker`，在会话列表、读取、发送、停止、事件入口处按来源分发，绝不为 Worker 会话启动本地 AgentSession；云端会话不写入本地 SDK `sessions/` 目录，只在 `pi-web/cloud` 缓存；`history`（分页读取 SDK 记录）和 `events`（`runId + seq`，断线后先取快照再接续）；侧栏「云项目」分组；追问可附图片 | 关闭 Pi 后服务器继续，重新打开完整显示、无重复消息 |
| P3 持久云项目 | `projects/`、`mirror.git` + 每会话 worktree、项目环境缓存、受控分支操作、工作副本生命周期 | 第二个会话直接用上次装好的依赖；未提交修改不丢 |
| P4 交互预览 | Three.js 离线场景包（隔离的本地资源服务和预览窗口，不放宽现有 iframe 沙箱硬规则）；运行中的开发服务器通过专用 SSH 端口转发实时预览 | 断网后能进地图、转视角、听音效 |
| P5 GitHub 闭环 | 成果与代码状态关联、更新已有 PR、显示 CI 检查、必需检查不过不能合并 | 从开分支到合并全程在聊天中完成 |
| P6 收敛 | Worker 上的 `/swarm`；旧 Debian 入口退出新建菜单 | 关掉桌面团队仍运行 |
| P7 专业媒体 | Remotion 成片与 Player、Blender 渲染和工程交付 | — |

## 安全边界（全阶段不变）

- 只通过 SSH 标准输入输出通信，不开公网端口；主机密钥严格校验，不转发 agent，不开端口转发（P4 的预览转发是单独的受控通道）。
- 云端管理 API 只接受本机显式请求（`isCloudRequest()`）。
- 发布、建 PR、合并只能由用户触发的独立 RPC 执行，模型不能自行发起；Windows 签名材料永不离开本机。
- 同一 Linux 用户下，正则和临时 HOME 不是沙箱：仅用于可信账号、可信仓库，并在界面上如实说明。
