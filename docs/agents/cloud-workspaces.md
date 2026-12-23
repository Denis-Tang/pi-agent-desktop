# 云开发：云项目、会话与成果交付（总设计）

本文是云开发的目标架构和分阶段约定。实现以 `worker/*` 独立 Worker 为唯一的新执行路径；旧的「原生 Debian 任务」见 [native-debian.md](native-debian.md)，冻结功能、只保留旧会话。

## 用户工作流（验收的最终依据）

1. 新建会话，工作位置切到远程，选服务器和 GitHub 仓库。
2. 在会话里让 Agent 开新分支、开发。电脑关机或退出 Pi，服务器上照常继续。
3. **在本机预览和审计成果**：图片、音频、视频、3D 模型（Three.js 场景、GLB/glTF），以后还有 Remotion、Blender 的产出。成果必须可靠地落到本机磁盘，服务器离线也能看。
4. 满意后让 Agent 提 PR，CI 通过后让它合并到起始分支。用户自己在 Windows 发版，签名材料永不上传。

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
projects/<owner>/<name>/                P3 新增（见「P3 持久云项目」）
  project.json  environment/{cache,tools}
locks/projects/<owner>/<name>.lock      P3 项目锁
```

P3 定稿时决定**不迁移会话**，每个会话仍在 `tasks/<id>` 下保留自己的完整克隆；共享仓库（mirror + worktree）推迟。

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

## P2 正式云聊天（本阶段施工范围）

目标：Worker 会话成为侧栏里的普通会话。点开后和本地会话用同一个聊天界面：完整对话、工具卡片、实时输出、追问（可附图）、停止都能用。关掉 Pi 后服务器继续干活；重新打开能接上，消息不重复也不缺失。

**铁律**：Worker 会话**绝不**作为本地 AgentSession 打开，也不被本地代码写入。具体落实为三条：
- 桌面端会话 id 是 `worker.<serverId>.<taskId>`（`workerSessionId()` / `parseWorkerSessionId()`）。它不是 UUID，所以不会和本地 SDK 会话 id 冲突；只看字符串本身就能分发，不依赖缓存。镜像文件里 SDK 自己生成的会话 id 是 Worker 那边的，桌面端一律不用。
- 每个接收会话 id 的入口，第一步都调用 `parseWorkerSessionId()`。
- 每个接收会话文件**路径**的入口（路径缓存、`switchSession`、`startRpcSession`、子代理恢复、作品扫描、文件授权等）都拒绝真实路径位于 `<AgentDir>/pi-web/cloud/` 下的文件。

协议常量、帧格式和事件精简规则：Worker 端以 `worker/chat.mjs` 为准，桌面端镜像在 `lib/worker-chat.ts`，由 `lib/worker-chat.contract.test.mjs` 保证两边一致。文件名和接口名已经固定，各施工任务据此并行。本节经过一轮 Codex 独立审查（2026-12-18）修订。

### 1. 一致性模型：与本地会话相同的顺序

本地会话之所以消息不重不漏，靠的是两点：SDK **先**把 `message_end` 发给订阅者，**再**同步追加到 JSONL（`agent-session.js` 的 `_processAgentEvent`）；页面收到事件就追加消息，而读取会话时整体替换消息数组，并在 `agent_end`、`agent_settled`、`prompt_done` 之后重新读取（`hooks/useAgentSession.ts`）。P2 原样保留这个顺序：

- **可见水位**：Worker 记录每个事件时，同时记下 SDK 处理完这个事件后 `session.jsonl` 的字节数 `bytes`。监听器里同步拿到事件内容，用 `queueMicrotask` 取文件大小。SDK 从 `_emit` 到同步追加之间没有 `await`，所以 microtask 一定在这次追加之后、下一个事件之前执行；`setImmediate` 会被后面的事件抢先，不能用。日志可以之后再异步写。桌面端代理按顺序转发事件，并把**可见水位**推进到已转发事件的 `bytes`。正在运行的会话，读取时只解析镜像中水位以内的部分，所以页面绝不会在收到某条消息的事件之前，就从文件里读到这条消息。
- **快照一致**：`streaming.json` 原子保存 `{runKey, seq, bytes, streaming}`。`follow` 的 header 就是这份快照，之后从 `seq+1` 开始补发事件，因此中途打开的页面得到的进行中消息不会缺头少尾。
- **页面只用一个 epoch**：代理在自己的生命周期内只用一个 `AgentEventLog`（一个 SSE epoch）。Worker 每轮的 `runKey` 和 `seq` 由代理内部管理，换轮次不换 epoch。浏览器只在 `connected` 帧更新 epoch（`lib/agent-event-connection.ts`）。
- **一轮的结束由代理统一发布**：SDK 的 `agent_end` 照常转发，但转发前先把镜像同步到可见水位，因为页面收到它会重新读取。SDK 的 `agent_settled` 先暂存；等 Worker 进入终态、`end` 帧到达、镜像同步到 `end.bytes` 之后，再依次发出 `agent_settled{aborted}` 和 `prompt_done{aborted}`。失败时**先**发固定文案的 `prompt_error`，**再**照常走完 `agent_settled` 和 `prompt_done`，因为 `prompt_error` 只显示通知，不解除页面的等待状态。原因是页面在发送后只靠 `prompt_done` 解除等待（`rpcPromptPendingRef`），而 Worker 的 SDK 不会产生这个桌面端事件。旧轮次迟到的 `end` 不能结束新的一轮。
- **读取时机**：运行中的会话，读取路由先同步镜像，**同步完成之后**才取 `visibleBytes`。如果同步期间水位又前进了，就再同步一次，然后只解析到这个水位并立即返回，让“取水位”到“返回响应”之间的时间尽量短，和本地会话一样。
- **已知局限，与本地会话相同**：页面读取时整体替换消息，收到事件时追加（`hooks/useAgentSession.ts`）。如果历史响应和 SSE 事件的到达顺序交错，运行中可能短暂出现一条重复或缺失，一轮结束时的整体重读会修正。本地会话也有同样的窗口。彻底解决需要页面参与：历史响应带上 SSE 的 epoch 和 seq，页面暂存读取期间收到的事件。这要改受硬规则保护的 `useAgentSession`，并且应当连同本地会话一起处理，所以单独立项，不在 P2 里做。
- **无法恢复的缺口**（不可丢弃的事件丢了、续传失败、代理重建）：代理要让页面整体重新读取，并从当前快照重新开始。施工时找出页面现有的触发方式；如果不改 `useAgentSession` 就做不到，就在报告里说明，不要自行修改。

### 2. Worker 端（`worker/*`，版本升到 0.3.0）

1. **事件日志** `runs/<runKey>/events.jsonl`：
   - 每个事件经 `slimEvent()` 精简后，用 `queueMicrotask` 取得 `bytes`，再写一行 `{seq, bytes, event}`（写入可以异步，但顺序必须和 `seq` 一致）；
   - `seq` 每一轮从 1 开始；精简结果为 `null` 的事件不占序号；
   - 单行超过 `EVENT_MAX_BYTES` 时写 `{seq, gap:true, bytes}`；文件超过 `EVENT_LOG_MAX_BYTES` 后，可丢弃事件只占序号、不写入；
   - 写日志失败**不能**让这一轮失败；
   - 新一轮开始时，删除上一轮的 `events.jsonl` 和 `streaming.json`。上一轮的结果已经在 `session.jsonl` 里了。
2. **快照** `runs/<runKey>/streaming.json`：在同一个写入流程里原子写 `{runKey, seq, bytes, streaming}`，最多每 `STREAMING_SNAPSHOT_INTERVAL_MS` 一次；每个 `message_end` 和一轮结束时，写 `streaming: null`。
3. **`history` RPC**：
   - 不取任务锁；
   - 用同一个文件描述符做 `fstat` 和读取；文件必须是普通文件、`nlink === 1`，检查方法照 `worker/deliver.mjs`；
   - 回包规则：`offset > 0` 时校验尾部哈希；不一致或 `offset > size` 时回 `reset`；否则回首行 `{ok, size, offset, length}`，后面紧跟 `length` 个字节，`length = min(HISTORY_MAX_BYTES, size - offset)`，通常一次就传完整个增量；
   - 文件不存在时 `size` 为 0。
4. **`follow` RPC**：
   - 不取任务锁；`events.jsonl` 和 `streaming.json` 的读取同样要求普通文件、`nlink === 1`，`fstat` 和读取用同一个文件描述符；
   - 首帧是 header（快照）；请求带的 `runKey` 等于当前轮时，从 `afterSeq` 之后补发；否则从快照的 `seq` 之后补发；
   - 只发完整的行；每 `FOLLOW_POLL_MS` 轮询一次；没有其他帧时每 `FOLLOW_HEARTBEAT_MS` 发一次心跳；
   - 终态用 `tasks.mjs` 的 `snapshot()` 判断，包括子进程已死的情况；所有事件发完后发 `{end, state, bytes, error?}`；
   - 超过 `FOLLOW_MAX_MS` 就关闭；stdout 写不进去时等 `drain`；对端断开后立即退出。
5. **图片**：`start` 和 `send` 接受 `images`，格式为 pi 的 `ImageContent`，`type` 可以省略；在 SDK 调用边界补齐 `type: 'image'`。允许只有图片、没有文字。一轮结束后，把 `request.json` 里的图片数据删掉，只留文字。
6. **轻量 `list`**：
   - 每个任务带 `title`（首条请求的前 200 个字符，单行）、`updatedAt`、`runKey`、`sessionBytes`；
   - `output` 截短到最后 1 KiB，避免任务一多就超过 SSH 回复的 4 MiB 上限；
   - 详细输出改由 `status` 获取。
7. `lib/worker-ssh.ts` 的部署清单 `files` 加上新文件：`chat.mjs`、`events.mjs`、`history.mjs`、`follow.mjs`。

### 3. 桌面服务端

- **`lib/worker-ssh.ts`**：新增 `workerHistoryRead()`（照 `workerReadStream` 写）和 `workerFollow()`（按行解析，单行上限 `EVENT_MAX_BYTES + 4 KiB`，超过 `FOLLOW_IDLE_TIMEOUT_MS` 没有任何帧就中断）；两者都走 `withWorkerTransport`（支持常规 SSH 及 Windows 仅 USB 的 `adb forward` 通道，见 `lib/cloud-usb.ts`）。`history` 和 `follow` 只供内部使用，`/api/cloud/worker` 拒绝转发它们。
- **`lib/worker-session-registry.ts`**：
  - 实现 `WorkerSessionRegistry`；
  - 每台服务器的 `list` 刷新同一时间只跑一个，最小间隔 `LIST_REFRESH_MS`，由 `/api/sessions` 和 running 通道的轮询触发；
  - 版本信息来自 `probe`，可以缓存更久；版本过旧时标记 `workerOutdated`；
  - 刷新失败只标记 `offline`，**不能**把任务当作已结束，否则会误发完成通知；
  - 发现某个任务从运行中变为终态、而当时没有代理在跟踪时，同步一次它的镜像，并发出变化通知。
- **`lib/worker-session-mirror.ts`**：
  - 同一会话的同步串行执行，只追加写入，每次追加后原子写 `mirror.json`；收到 `reset` 时先写临时文件再原子替换；
  - 镜像只发布完整的 JSONL 行；
  - 大小没变就跳过（`list` 里的 `sessionBytes` 和本地一样时，不发起 SSH）；
  - `waitMs` 到了就先返回已有镜像，并标记 `offline: true`；
  - 零字节的镜像**不能**交给 SDK 打开，因为 SDK 会自己写一个新的会话头进去；读取方要直接返回空对话。
  - **按前缀解析**：`lib/session-reader.ts` 的 `openSessionManager()` 会解析并缓存整个文件，没有字节上限。需要新增一个只读的前缀解析入口，只读前 N 个字节，并且截断点必须落在行边界上；缓存的键要包含 N，或者干脆不缓存。
- **`lib/worker-session-proxy.ts`**：
  - 每个会话一个单例，挂在 `globalThis`；
  - 只在有页面观看、并且这一轮正在进行时保持一条 `follow`；最后一个页面离开 `PROXY_IDLE_CLOSE_MS` 后关闭，服务器上的任务照常继续；
  - 用 `lib/streaming-message.ts` 的 `streamReducer` 维护 `streamingMessage`，注意保留流式工具参数里的原始输入；
  - 按第 1 节维护可见水位和一轮结束的事件；
  - 断线后带 `runKey + afterSeq` 重连，指数退避，上限 30 秒；
  - `runState()` 由 header 和 `end` 帧推出；`send()` 见下面「发送」一条。
- **入口**：每个入口先调用 `parseWorkerSessionId(id)`，命中后要求 `isLocalRequest(req)`（中继请求一律 403），然后：
  - **分发**（只读或经过代理）：
    - `GET /api/sessions` 合并 `listWorkerSessions()`；
    - `GET /api/sessions/[id]`：运行中的会话先 `proxy.ready()`，再把镜像同步到可见水位，只解析到水位为止；非运行中的会话同步后解析完整镜像。用 `openSessionManager` 走原有的解析代码，响应里的 `info.id`、`cwd` 覆盖为桌面端的身份，镜像会话头里的 `cwd` 不能用于本机的任何文件系统或 git 操作；
    - `GET /api/sessions/[id]/state`、`/context`（只读当前分支和分页）、`/entries`（按需加载工具图片和思考内容）；
    - `GET` 和 `POST /api/agent/[id]`、`/api/agent/[id]/events`、`/api/agent/[id]/lease`（返回代理的活动状态）；
    - `GET /api/agent/running` 和 `/api/agent/running/events` 合并 `runningWorkerSessionIds()`，并订阅 `onWorkerSessionsChanged`。
  - **拒绝**（409，`code: "worker_session"`）：
    - `PATCH /api/sessions/[id]`（重命名、可写打开）、单个删除和批量删除（`app/api/sessions/delete`、`lib/session-delete.ts`，包括递归目标）；
    - `fork`、`export`、`reference`、`auto-name`、`continue-in-project`；
    - `/api/agent/[id]/bash-output`、`/api/chat-folder/reveal`；
    - 旧 Debian 的 `/api/cloud/sessions`（两种会话严格分开）。
  - **跳过**：`/api/sessions/stats`、作品扫描（`app/api/artifacts/item`）、文件授权（`app/api/files/[...path]`）不得因为 Worker 历史而授权任何本地路径。
  - **路径防线**：`lib/session-reader.ts` 的路径缓存和解析、`lib/session-replacement.ts` 的 `switchSession`、`lib/rpc-manager.ts` 的 `startRpcSession` 与工具设置、`lib/subagent-runtime.ts` 的按路径恢复，都拒绝 `pi-web/cloud` 下的真实路径。`lib/cloud-cwd.ts` 的 `isCloudCwd()` 也覆盖 `pi-web/cloud`，这样新建本地会话、终端、文件索引、`cwd/validate` 会自动拒绝 Worker 项目目录。
- **发送**：
  - `prompt` 只在空闲时接受；运行中、请求无效、Worker 明确拒绝时，返回 `{code:"prompt_rejected", accepted:false}`，页面据此恢复草稿（`lib/agent-client.ts`）；
  - 图片用 `validSendImages` 校验。`/api/cloud/worker` 目前把请求体限制在 512 KiB，对带图片的 `start` 和 `send` 要放宽到能容纳 `MAX_SEND_IMAGES_TOTAL_BYTES` 的 base64（约 28 MiB），其他操作保持 512 KiB；
  - `requestId`：用请求体里的合法 UUID，没有就由代理在**这次用户提交**里生成一次，结果不明时重试复用同一个；
  - `abort` 转成 `stop`；`get_state` 由代理合成；其余命令返回 409。

### 4. 界面

- **侧栏**：
  - 按 `cwd`（Worker 项目目录）分组，组名为「`owner/repo` · 服务器名」，带云朵图标；
  - `isWorkerProjectCwdHint()` 或 `source === "worker"` 时，屏蔽本地项目菜单；
  - Worker 会话行隐藏分叉、侧聊、文件、终端、重命名、删除；
  - 离线时显示离线标记；版本过旧时显示「需要更新 Worker」；
  - 运行中照常转圈（状态来自 running 通道）。
- **聊天页**：复用 `ChatWindow`。
  - 输入框：
    - 模型固定为任务模型，不能切换；
    - 不提供本地会话引用和文件展开、文件附件、`@`、`!` 命令、队列、侧聊、工具预设；
    - 可以贴图，前端按常量提示上限；
    - **运行中无论输入框里有没有草稿，都能停止**；运行中不能发送，提示「云端任务运行中，完成后可继续追问」。
  - 顶部状态条 `WorkerSessionBar`：显示「服务器 · 仓库 · 分支 · 状态」，按钮「改动与 PR」「成果」在右侧面板打开 `WorkerTaskDetail`。在这里打开时，它的状态取自会话，不再自己每 2 秒轮询；它原有的追问入口隐藏，追问统一走聊天输入框。
  - 离线时只读，沿用 P1 的离线提示。
- **新建**：在「云开发 · 独立 Worker」里启动任务后，直接进入这个会话（id 用 `workerSessionId()`）。
- **版本过旧**：低于 0.3.0 时提示去「设置 → 开发服务器」部署，点开仍是 P1 的面板。
- 中英文案、非线性动效（遵守 `prefers-reduced-motion`）、`.app-menu` 照常遵守。

### 5. 不在 P2 范围内

运行中插话或排队、切换模型、分支导航和分叉、手动压缩、Worker 上的 `/swarm`、删除云端任务、持久环境（P3）。

对话内容（包括工具输出和模型返回的错误）按原样显示。这是用户自己服务器上的内容，和 Codex、Claude 的远程会话做法一致。P1 的「只返回固定文案」规则仍然只针对 RPC 错误。

### 6. P2 验收

- Worker 单测：
  - 事件编号、`bytes` 在追加之后才记录（用真实 SDK 加 faux 模型验证）、gap、日志写满；
  - 快照与 `seq` 一致；
  - `history` 的分块、尾部哈希、`reset`、链接被拒绝；
  - `follow` 的补发、心跳、`end`、子进程已死、半行、对端断开；
  - 图片的上下限，以及一轮结束后删除图片数据。
- 契约测试：`lib/worker-chat.contract.test.mjs`。
- 集成测试：用本机 `node` 代替 ssh，运行真实的 `worker/main.mjs` 和 faux 模型，接**真实的代理和路由**。要覆盖：
  - 在消息落盘之前和之后、工具执行中、两轮之间断开 `follow`；
  - 桌面端重启时任务已结束；第一轮还没有会话文件；旧轮次的 `end` 迟到；镜像同步超过 3 秒；
  - 超过 50 条历史（分页）；超大图片；日志缺口；失败的终态；停止后不播放完成音；
  - 多个页面同时打开、页面隐藏后恢复、没有代理跟踪时任务结束，完成通知恰好一次；
  - 中继请求、批量删除、按路径切换会话，都不会触发本地启动或写入。
  以上每一条都要断言没有重复消息、没有缺失消息，并且 `startRpcSession` 从未被调用。
- 浏览器 e2e（`e2e/worker-chat.mjs`）：侧栏分组、打开、实时输出、刷新后不重复、停止、离线只读、版本过旧；截图覆盖桌面和 400px 窄窗口、深浅两种主题，并逐张查看。
- 真机验收（需要用户同意部署 0.3.0，由用户在普通终端启动）：新建会话 → 实时看到过程 → 关掉 Pi → 任务完成 → 打开 Pi，完整显示且不重复 → 带图追问 → 停止。

## P3 持久云项目（本阶段施工范围）

**目标**（用户原话的要求）：开发时装好的依赖和工具能保存，并且留在项目里；在同一个云项目里新建会话时，能复用之前的开发环境；每个会话有一份独立的工作副本；用完不留临时文件。

**验收**：
- 同一个仓库的第二个会话装依赖时命中缓存，明显更快；第一个会话装的全局工具，第二个会话直接能用；
- 两个会话的改动互不影响；
- 「结束工作」后，工作副本被删除，对话记录、成果和环境都保留；
- 不会在用户不知情的情况下删掉任何没有推送到 GitHub 的内容。

**协议**：常量和校验规则以 `worker/project.mjs` 为准，桌面端镜像在 `lib/worker-projects.ts`，由 `lib/worker-projects.contract.test.mjs` 保证两边一致。本节经过一轮 Codex 独立审查（2026-12-18）修订。

**信任边界（如实说明）**：Agent、准备脚本和 Worker 用的是同一个 Linux 用户。本节的各种检查只能防误操作，不是沙箱；项目之间、会话之间都没有隔离。只能用于你自己信任的仓库，这一点从 P1 起就没变。

### 1. 布局：每个会话仍然完整克隆一份

```text
~/.pi-worker/
  projects/<owner>/<name>/        一个云项目（仓库名统一小写）
    project.json                  { schema, repo, setup?, createdAt, updatedAt }
    environment/cache/<工具>/      npm、pnpm、yarn、corepack、pip、uv、go、playwright 的缓存
    environment/tools/            npm -g、cargo install、pip --user、go install、uv tool 装的工具；tools/bin 在 PATH 上
  locks/projects/<owner>/<name>.lock   项目锁（放在项目目录之外，删除项目后不会出现两个锁文件）
  tasks/<id>/                     会话，仍然放在这里（P1、P2 的布局不变）
    repo/                         这个会话自己的完整克隆（和现在一样）
```

**共享仓库（mirror + linked worktree）推迟**，原因是审查确认了它会带来三个问题：
- P1 的成果自动发现要求 `.git` 是目录（`worker/deliver.mjs`）；
- 一个会话改了共享的 git 配置，会影响 Worker 自己执行的 git 操作；
- 全量拉取会改变别的会话发布 PR 时依据的基准。

等真机实测证明克隆是瓶颈，再单独做。

### 2. 项目与持久环境（`worker/run.mjs`、新文件 `worker/projects.mjs`）

- **项目的确定**：由任务的 `repo` 推出（`projectKey()`），大小写不敏感。旧任务也属于对应的项目。
- **每轮运行的工具环境**（包括准备脚本）= 现有的 `commandEnvironment()` 加上 `projectEnvironment(<项目>/environment)`；PATH 前面加上 `projectPath()`。
  - **HOME 仍然是每轮的临时目录**；授权文件和 GitHub 凭据永远不进入工具环境。
  - 第一次使用时创建目录，权限 0700。创建、读取、清理时，遇到符号链接或指向目录之外的路径一律拒绝。
  - **告诉模型**：项目环境生效时，系统提示在 `policy` 之后追加 `PROJECT_TOOLS_NOTE`（`worker/environment.mjs`），说明全局安装（`npm i -g`、`pip install --user`、`uv tool install`、`cargo install`、`go install`）会进入项目环境、后续会话复用、不改仓库。`policy` 的第一句是「仓库改动只在这个 checkout 里做」。2026-12-19 真机验收时，旧措辞「只在这个 checkout 里工作」让模型以"装到 checkout 外面"为由拒绝了 `npm i -g`。
  - `npm ci` 每个新 checkout 都要把全部包重新解压到 `node_modules`。真机上这个仓库（853 个包）冷、热两次都是 45 秒，所以"缓存热了，准备就快"不成立。推断（未单独测量）：瓶颈在解压和写盘，缓存只省下了下载。要提速，得让多个会话共享已解压的依赖（pnpm 的硬链接存储，或者按 lockfile 复用 `node_modules`），这是后续的设计题。
- **不设 `RUSTUP_HOME`**，以免把已安装的工具链藏起来。
- **Node 使用系统自带的**（`npm_config_prefix` 和 nvm 不兼容，P3 不支持 nvm）。
- **Python 命令行工具推荐用 `uv tool install`**：Debian 遵循 PEP 668，会拒绝 `pip install --user`。
- `GIT_ALLOW_PROTOCOL=''` 保持现状，所以通过 git 地址声明的依赖仍然装不了（已知限制）。
- 两个会话同时往同一个工具目录安装同一个工具，P3 不做协调（已知风险，概率低）。

### 3. 准备脚本（模型开始之前执行，由 `checkout.json` 里的标记触发）

新会话克隆完成后，`checkout.json` 写成 `{ startTree, startHead, setup: "pending" }`。之后每一轮在模型开始之前，只要 `setup.json` 的状态是 `pending`、`stopped` 或 `interrupted`（或者 `setup.json` 还不存在、而 `checkout.json` 标记为 `pending`），就执行准备脚本。旧任务的 `checkout.json` 只是 `true`，不会执行准备脚本。这样测试也可以直接准备好一份 checkout，不用依赖网络克隆。

1. **仓库命令**：checkout 里如果有 `.agents/environment.json`，并且 `install` 合法（`repoInstallCommand()`），先执行它。这和 Antigravity 是同一个约定。读取这个文件时要求它是普通文件，不能是链接。
2. **项目脚本**：再执行 `project.json` 里的 `setup`。**第一阶段失败就不执行第二阶段。**

执行和中止：
- 每个阶段用 `bash -c <脚本>` 执行，放在独立的进程组里（`setsid`），工作目录是 checkout，环境和第 2 节相同，最多跑 `SETUP_TIMEOUT_MS`；
- 超时或停止时：先给整个进程组发 TERM，5 秒后发 KILL，并等它真正退出；
- 输出的末尾 `SETUP_LOG_TAIL_BYTES` 写进 `runs/<runKey>/setup.log`。

状态记在 `tasks/<id>/setup.json` 里，任务快照里带上 `setup: {state, phase?}`：
- `done`、`failed`、`skipped`（没有任何脚本）：这三种之后不再执行；
- `stopped`（被停止）、`interrupted`（进程中途消失）：**下一轮发送之前重新执行**；
- 被停止时，这一轮不启动模型，直接以 stopped 结束；
- 失败时，照常启动模型，并在提示里追加「环境准备失败（仓库命令 / 项目脚本），请先检查并安装需要的依赖」；
- 进度文字显示「正在准备环境…」。

日志只能按需通过 `setupLog {id}` RPC 读取（每次最多 `SETUP_LOG_TAIL_BYTES`），**不做脱敏**：日志由用户自己的脚本产生，环境里也没有凭据。

### 4. 会话生命周期（`worker/projects.mjs`、`worker/git.mjs`）

**创建会话时**，在 `checkout.json` 里记下开工时的内容树：`{ startTree, startHead, setup }`。旧任务的 `checkout.json` 是 `true`，没有这个记录，就以 HEAD 的树作为开工时的内容（Agent 一般不会自己提交）。

**`finish {id, force?}`（结束工作）**：

- **持锁顺序**：先拿项目锁，再拿任务锁；`stop` 与 `status` 不取任务锁（避免 `publish.mjs` 等待 CI 期间阻塞停止操作）。删除项目、清空缓存时，**任务锁一律用非阻塞方式拿**，拿不到就拒绝，避免两种操作互相等待而卡死。
- 先在任务锁内重新确认任务空闲。正在运行就返回 `blocked: "running"`，`force` 也不行。
- **判断能不能安全删除**（不带 `force` 时）：先用 `snapshot()` 的算法算出 checkout 当前的完整内容树（包括已跟踪和未跟踪的文件，不包括被忽略的文件），然后：
  - 等于 `startTree`，或者等于最后一次**已确认推送**的发布提交的树（`publication.previous === publication.commit`，或 `manualBranch` 模式下工作区树与已确认推送的 `publication.head` 一致）→ 可以删除；
  - 真实暂存区里有既不在 HEAD 里、也不在当前内容树里的内容，或者有未解决的冲突 → `dirty`；
  - 发布过，但之后又有改动 → `dirty`；
  - 从没发布过，但有改动 → `unpushed`。
  - **PR 已合并本身不能证明可以删除**：用户可能发布了 A，又继续改了 B。
- **删除过程**：
  1. 先在 `task.json` 里写 `finishing: true`；
  2. 删除 `repo/`。被忽略的文件（`node_modules`、构建产物）一起删掉，需要的成果 P1 已经打包；
  3. 再写 `finished: true`。
  - 如果下次访问时发现 `finishing` 已经写了、但 `repo/` 不存在，就补写 `finished`。
- **合并后自动结束**：`merge` RPC 成功后，按不带 `force` 的规则尝试结束。不允许删除时，合并结果照常返回，只是不结束会话。
- **数量上限**：创建新会话后，如果项目里未结束的 checkout 超过 `MAX_PROJECT_CHECKOUTS`，就按"最后更新时间"从旧到新，尝试用不带 `force` 的规则结束空闲会话。拿不到任务锁的直接跳过；都不允许删除就算了，新会话照常创建。
- **已结束的会话只读**：`send`、`diff`、`pr`、`merge` 都返回固定文案「这项工作已结束，可以在同一分支新建会话继续」。`history`、`follow`、成果读取照常可用。

### 5. 项目 RPC（`worker/main.mjs` 分发；读请求不取锁）

- **`projects`**：返回每个项目的 `WorkerProjectSummary`。
  - 会话数按 `tasks/*/task.json` 里的 `repo` 统计；
  - 大小用 `du -sk` 测，**整个列表最多 20 秒**，超时的那一项记 `null`；
  - `repoInstall` 看最新一个未结束 checkout 里的 `.agents/environment.json`，没有 checkout 时为 `null`。
- **`projectSet {repo, setup}`**：持项目锁，设置或删除项目脚本，项目不存在时创建。
- **`clearCache {repo}`**：持项目锁，非阻塞地拿到这个项目所有任务的锁，并确认没有会话在运行，然后清空 `environment/cache`（`tools` 保留）。
- **`deleteProject {repo, confirm}`**：`confirm` 必须和仓库名逐字相同；锁的规则同上；对每个未结束的会话执行 `force` 结束，再删除项目目录；对话记录和成果保留。
- **`setupLog {id}`**：见第 3 节。
- 所有错误都只返回固定文案。

### 6. 桌面端

**服务端**：
- `lib/worker-ssh.ts`：
  - `validWorkerRequest` 加上新动作；
  - 部署清单加上 `project.mjs` 和 `projects.mjs`；
  - `projects` 的超时放宽到 40 秒。
- `/api/cloud/worker`：转发新动作。`deleteProject`、带 `force` 的 `finish`、`clearCache` 只接受本机请求。
- 注册表的会话行加上 `finished`、`setup`；`finished` 的会话在 `/api/agent/[id]` 的 `prompt` 上返回 `prompt_rejected`。
- 版本判断：
  - Worker 低于 `MIN_PROJECT_WORKER_VERSION`：项目功能隐藏，提示部署 0.4.0；
  - Worker 为 0.3：P2 的聊天照常可用；
  - 两种能力分开判断。

**界面**：
- **侧栏**：
  - 云项目分组的组头加「＋」，在这个项目里新建会话。服务器和仓库预先填好，基础分支从 Worker 0.5.0 起默认使用仓库默认分支，旧版默认 `main`。**每个新会话默认自动生成新分支名**。
  - 已结束的会话显示为灰色，带"已结束"标记。
- **设置 → 开发服务器**：每台服务器下列出它的云项目：
  - 仓库、环境和 checkout 各占多少空间、会话数（运行中 / 已结束）；
  - 项目脚本编辑框。如果仓库里有 `.agents/environment.json`，提示"仓库里的安装命令会先执行"；
  - 「清空缓存」「删除项目」。删除需要手动输入仓库名。
- **聊天页状态条**：
  - 「结束工作」：被拦下时，用一句话说明原因（运行中 / 上次推送之后又有改动 / 改动还没推送）。有改动时，二次确认「放弃这些改动并结束」才发 `force`；
  - 已结束的会话只读，显示「在此分支新建会话」；
  - 显示环境准备的进度；失败时显示警告，可以展开日志末尾（来自 `setupLog`）。

### 7. 不在 P3 范围内

共享仓库（mirror + worktree）、`.agents/environment.json` 里的终端标签页、维护脚本、nvm 和 rustup 的多版本管理、跨服务器复制项目、磁盘配额和自动清理缓存、项目之间的安全隔离。

### 8. P3 验收

- **Worker 单测**（临时目录；远端用本地 bare 仓库，测试中通过 git 配置的 `url.<本地>.insteadOf` 指过去，不加生产代码里的测试开关）：
  - 持久环境：变量和 PATH 生效；一个会话用 `npm_config_prefix` 装的命令，另一个会话能用；环境目录里出现指向外部的链接时被拒绝；
  - 准备脚本：执行顺序、第一阶段失败就不执行第二阶段、超时会结束孙进程、停止后不启动模型、`stopped` 在下一轮重新执行、`failed` 不重新执行、日志末尾；
  - `finish`：
    - 发布了 A、又改了 B、再合并 A 时，不能自动结束；
    - 暂存区里有独有内容时会拦下；
    - 有冲突时会拦下；
    - 被忽略的文件会被删除；
    - `finishing` 中断后能补写 `finished`；
    - `force` 对运行中的会话无效；
  - 锁：`send` 和 `finish`、`deleteProject`、`clearCache` 同时发生；数量上限遇到忙的任务时跳过；
  - 已结束的会话拒绝 `send`、`diff`、`pr`、`merge`，`history` 和成果照常可读。
- **契约测试**：`lib/worker-projects.contract.test.mjs`。
- **真实全链路测试**：沿用 `lib/worker-chat.real.test.mjs` 的写法，同一个项目先后两个会话：
  - 第二个会话能用第一个装的工具，准备脚本只执行一次；
  - 结束第一个会话后，P1 的成果和 P2 的历史仍然可读；
  - 桌面端连的是旧版 Worker 时，项目功能自动隐藏。
- **浏览器 e2e**：设置页的项目列表、项目脚本、删除确认、结束工作的两步确认、已结束会话只读、准备失败的警告；深浅主题、桌面和窄屏都要截图并逐张查看。
- **真机验收**（需要用户同意部署 0.4.0，在普通终端运行）：
  - 在 `Denis-Tang/pi-agent-desktop` 上先后开两个会话，都执行 `npm ci`，记录各自的耗时，以及 npm 缓存目录的大小变化；
  - 第一个会话里 `npm i -g` 一个小工具，第二个会话里能直接用；
  - 设置项目脚本后，新会话会自动执行；
  - 结束第一个会话后，checkout 被删除，对话记录和成果还在。

## 新建会话的远程入口

- `ComposerWorkLocation` 在未发送的项目和独立会话里都提供「本机 / 远程」。本机的「不选项目」使用服务端返回的聊天根目录；远程支持三种形态：选择 GitHub 仓库、使用已保存的远端工作区（`components/remote-workspaces.ts`），或在 Worker ≥ 0.6.0 上以「无仓库空项目 / 临时目录」（`pi-workspace/<uuid>` / `pi-scratch/<uuid>`）起步。服务器、仓库和分支分开选，仓库搜索和分支列表沿用 `/api/cloud/repos`、`/api/cloud/branches`。
- `RemoteComposer` 由 `probe` 取模型，按服务器记忆。`start` 发送 `base: ""` 表示仓库默认分支（要求 Worker ≥ 0.5.0），在支持手动分支的 Worker 0.6.0 上可通过 `manualBranch: true` 以 detached HEAD 起步，由用户或 Agent 自行决定工作分支。显式选分支仍可用旧版 Worker。切换位置可带文字和图片，不发送本机文件。相同请求丢失回执时复用任务 UUID，重试键只存摘要，不存提示或图片。
- 成功后先写任务摘要，再通过 `startedWorkerSession` 打开 P2 会话。侧栏项目区「＋」菜单（`RemoteWorkspaceAddMenu` / `RemoteWorkspaceDialog`）支持直接新建持久远端项目（关联 GitHub 仓库或跳过 GitHub 创建空目录）；旧 Debian 会话仍可在侧栏打开并使用 `/swarm`。浏览器回归：`node e2e/work-location.mjs`、`node e2e/worker-chat.mjs`、`node --test components/ComposerWorkLocation.worker.browser.mjs`。

## Worker 0.5.0 对话发布与合并

- 新任务把选定的起始分支记为 `base`。留空时，Worker 在首次创建时查询 GitHub 的 `default_branch`。工作分支 `branch` 沿用 `pi/YYYY-MM-DD-xxxx` 命名，也可指定新分支。PR 从 `branch` 指向 `base`。旧任务缺失的 `base` 按 `main` 处理，直接在已有功能分支工作的旧任务仍向 `main` 提 PR。
- `worker/run.mjs` 在清理环境之前为发布子进程保留原有 HOME、PATH 和授权查找变量。两个串行工具通过 IPC 调用 `worker/publish.mjs`，子进程持有同一个任务锁并核对当前轮次。工具只返回结构化结果或简短错误。外部 RPC 仍要求会话空闲。
- `publish_pull_request({title, body})` 在 Worker 内生成并复核 diff，推送快照提交，创建 PR 或更新已有开放 PR 的标题和正文。PR 号和状态保存在 `.git/pi-worker-publication.json`。
- `merge_pull_request()` 读取任务的 PR，在 GitHub 上核对仓库、分支和开放状态。两种入口都用 PR head 的树判断是否有工作流。有工作流时检查该 SHA 的 check runs 和各上下文最新的 commit status，尚无检查、仍在运行或未通过均拒绝。无工作流时标明「该仓库没有 CI」。合并请求绑定同一 SHA。工具合并后保留工作副本，按钮合并仍按 P3 规则尝试结束工作。

## Worker 0.6.0 非 GitHub 工作区、手动分支与仅 USB 传输

- **非 GitHub 工作区（`folder` / `scratch`）**：`repo` 允许使用保留命名空间 `pi-workspace/<uuid>`（持久化远端空项目）或 `pi-scratch/<uuid>`（一次性远端工作目录）。Worker 初始化本地目录而不克隆 GitHub，跳过仓库级 `.agents/environment.json` 并保留对话历史、成果交付与环境隔离；项目 RPC（`projectSet` / `clearCache` / `deleteProject`）和项目列表拒绝将保留前缀当作 GitHub 项目操作。
- **手动分支（`manualBranch: true`）**：启动任务时不自动切出 `pi/YYYY-MM-DD-xxxx` 分支，改为 detached HEAD；`diff` 返回当前检出分支 `currentBranch`，发布 PR 时在 `.git/pi-worker-publication.json` 记录 `head` 以便 `finish` 在工作区树与已推送 `head` 一致时免 `force` 结束工作。
- **Windows 仅 USB 传输（`lib/cloud-usb.ts`）**：服务器配置支持 `transport: "usb"`（绑定 `usbDevice` 序列号与设备端 `usbPort`），通过 `GET /api/cloud/servers?usb=devices` 枚举已授权的 ADB 设备。所有 Worker RPC（含 `history` / `follow` / `deliveries`）经由 `withWorkerTransport()` 建立一次性本机 `adb forward` 隧道并附带严格 `HostKeyAlias` 校验，永不回退到 Wi-Fi/以太网；服务端点或传输方式变更时会触发 `ServerEndpointChanged` 供注册表与代理刷新连接，USB 诊断通过 `usb-setup` / `usb-device` / `usb-host-key-alias` 反馈至 `ServerUsbFields` 与 `RemoteComposer`。

## 后续阶段（只定方向，具体约定到时补充）

| 阶段 | 内容 | 验收 |
|---|---|---|
| P2 正式云聊天 | 见上方「P2 正式云聊天」一节 | 关闭 Pi 后服务器继续，重新打开完整显示、无重复消息 |
| P3 持久云项目 | 见上方「P3 持久云项目」一节 | 第二个会话直接用上次装好的依赖；未提交修改不丢 |
| P4 交互预览 | Three.js 离线场景包（隔离的本地资源服务和预览窗口，不放宽现有 iframe 沙箱硬规则）；运行中的开发服务器通过专用 SSH 端口转发实时预览 | 断网后能进地图、转视角、听音效 |
| P5 GitHub 闭环 | 成果与代码状态关联、显示 CI 检查详情 | 从开分支到合并全程在聊天中完成 |
| P6 收敛 | Worker 上的 `/swarm`（旧 Debian 入口已退出新建菜单） | 关掉桌面团队仍运行 |
| P7 专业媒体 | Remotion 成片与 Player、Blender 渲染和工程交付 | — |

## 安全边界（全阶段不变）

- 只通过 SSH 标准输入输出通信，不开公网端口；主机密钥严格校验，不转发 agent，不开端口转发（P4 的预览转发是单独的受控通道）。
- 云端管理 API 只接受本机显式请求（`isCloudRequest()`）。
- 发布和合并分别由用户要求，可通过按钮或对话工具执行。系统提示要求 Agent 分别获得指令，授权环境只供独立发布进程使用。禁止通过模型的命令行直接发布、合并或读取凭据。Windows 签名材料永不离开本机。
- 同一 Linux 用户下，正则和临时 HOME 不是沙箱：仅用于可信账号、可信仓库，并在界面上如实说明。
