# Pi Agent

[English](./README.md) | **简体中文**

`pi-agent-desktop` 是Pi Agent 的 Windows 桌面分支。它将 [pi](https://github.com/earendil-works/pi) 的 Agent 能力封装成一个可独立安装的 App。

## 主要功能

- 按项目浏览和继续历史 Pi 会话，无需查找终端历史或 `.jsonl` 文件。
- 在桌面窗口中与 Agent 实时对话，查看思考、工具调用、上下文用量、成本和压缩状态。
- 从历史消息继续分支，或将会话 Fork 为独立会话。
- 管理模型、OAuth/API Key、自定义模型配置、Skills 和 Plugins。
- 在侧边栏切换 Git worktree，并浏览项目文件。
- 定时任务：按计划（每小时、每天、每周、自定义 cron 或仅一次）在新会话里运行保存好的提示词。App 运行期间（窗口收起到托盘也算）就会执行，默认只读工具，睡眠错过的运行会补跑一次，成功或失败都会通知你。
- 预览源码、Diff、Markdown、图片、音频、PDF 和 DOCX 等文件。
- 支持深色模式、会话自动命名、完成提示音和运行状态恢复。
- 每天检查本分支的稳定 GitHub Release，并在发现更新时提醒用户。
- 通过一个升级按钮安装完整、签名的 Pi Agent 新版本并自动重启。

![Pi Agent 浅色模式界面](./docs/screenshots/pi-agent-light.webp)

![Pi Agent 深色模式界面](./docs/screenshots/pi-agent-dark.webp)

**[下载 Windows x64 安装程序](https://github.com/Denis-Tang/pi-agent-desktop/releases)**

## 安装与使用

从本分支的 `desktop-v*` 发行版下载并运行 NSIS 安装程序。应用自带 Node.js、本地服务和 Pi SDK。命令行版 Pi 需另行安装。

### 使用现有 Pi 数据

Pi Agent 默认读取 Pi 的本地数据目录：

```text
~/.pi/agent/
```

其中会话通常保存在：

```text
~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl
```

如果电脑上已经使用过 Pi，安装 App 后可以继续浏览原有会话、模型和认证配置。可以通过 `PI_CODING_AGENT_DIR` 指向其他 Pi Agent 数据目录。

模型密钥和会话数据保留在用户电脑上；文件浏览 API 仅允许访问当前会话、所选项目和显式授权的工作目录。

## 版本检查与升级

本分支每天检查 [Denis-Tang/pi-agent-desktop](https://github.com/Denis-Tang/pi-agent-desktop/releases) 的最新稳定版。设置中的升级按钮安装整套签名桌面应用。版本和签名要求见 [FORK.md](./FORK.md)。

## HTTP 代理

在 **设置 › 常规 › 网络代理** 中打开开关，填入 `http://127.0.0.1:7890` 这样的地址，本应用的出站请求就会经由 HTTP(S) 代理发出：模型 API、模型列表、登录鉴权、更新检查，以及之后由 Agent 或终端启动的命令。其他软件保持直连，不需要开启 TUN 模式。修改立即生效；`localhost` 和 `127.0.0.1` 始终不走代理；**测试连接** 会直接告诉你代理是否可用。设置保存在 `~/.pi/agent/pi-web/settings.json` 的 `networkProxy` 中。

开关关闭时，仍然使用标准的 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY` 环境变量，其次是 pi `settings.json` 里的 `httpProxy`。例如从终端启动开发服务时：

```bash
HTTP_PROXY=http://127.0.0.1:7890 \
HTTPS_PROXY=http://127.0.0.1:7890 \
NO_PROXY=localhost,127.0.0.1 \
npm run dev
```

## 错误报告与使用情况

**默认关闭，没有内置上传地址。** 需要在启动服务前明确设置 `PI_WEB_TELEMETRY_URL`，并在 **设置 › 常规 › 隐私 › 发送错误报告与使用情况** 中手动开启。地址应为完整的 HTTPS 接收地址（含路径），仅本机回环地址允许 HTTP。未配置有效地址时，不收集新报告，不累积待上传数据，也不发送以前保存的报告。

启用后，应用按已结束的自然日汇总以下数据并发送到你配置的接收端。

- **错误**：服务端和页面中未被捕获的错误，包括错误类型、错误信息的第一行、调用栈、发生位置（路由模式或页面名），以及当天的次数和首次、末次发生时间。路径只保留应用自身的文件（`node_modules/…`、`.next/…`、`<app>/…`）；其余路径、家目录、URL 查询参数、邮箱地址以及任何像密钥或令牌的内容，在保存前都会被替换掉。
- **功能使用次数**：按天统计，例如 `cmd.prompt: 12`、`session.new.project: 2`、`page.tasks: 1`、`settings.mcp: 1`。
- 一个随机安装 ID（在本机生成，不关联任何账号或设备序列号）、应用版本、操作系统与 CPU 架构，以及是桌面版还是 Web 服务。

报告不包含对话、文件或密钥字段。接收端能看到连接的来源 IP，请只使用你信任的地址。

待发送的报告保存在 `~/.pi/agent/pi-web/telemetry.json`（最多 14 天），关闭开关会立即删除。在环境变量中设置 `DO_NOT_TRACK=1` 或 `PI_WEB_TELEMETRY=0` 可在该机器上关闭；`CI` 环境下也会自动关闭。

## 本地开发

### 环境要求

- macOS 11+（Apple Silicon 或 Intel）、Windows 10/11 x64，或使用 WebKitGTK 4.1 和 GTK 3 的 Linux x64
- Node.js 22（推荐）
- npm
- Rust 1.85+
- macOS：Xcode Command Line Tools
- Windows：Microsoft C++ Build Tools 与 WebView2

### 启动 Web 开发服务器

```bash
npm install
npm run dev
```

开发服务器运行在 [http://localhost:30141](http://localhost:30141)，不会自动打开浏览器。`npm run web` 启动同一个 loopback 服务器，并在就绪后用桌面浏览器打开 `http://127.0.0.1:30141`。在 WSL 中打开的是 Windows 浏览器。见 [Web profile](./docs/web-profile.md)。

日常开发期间不要运行 `next build` 或 `npm run build`。这些命令会写入 `.next/`，可能干扰正在运行的开发服务器；正式构建由桌面准备脚本或 CI 完成。

### 网络暴露（局域网）

`npm run dev` 和 `npm start` 只监听 `127.0.0.1`。`npm run dev:lan`、`npm run start:lan` 与 `pi-web -H 0.0.0.0` 会监听所有网卡。Pi Agent 能以你的身份执行 shell 命令（终端标签和 agent 自身工具）并读取文件，因此**任何能访问该端口的人都拥有同样的权限**。使用局域网模式前请先设置密码：

```bash
PI_WEB_PASSWORD='换成足够长的口令' npm run dev:lan
```

设置 `PI_WEB_PASSWORD` 后，浏览器首次访问需要输入密码，连续失败会被限流。连接仍是明文 HTTP，请放在 HTTPS 或可信 VPN 之后；如需用 IP 以外的域名访问，用 `PI_WEB_ALLOWED_HOSTS`（逗号分隔）放行。未设密码时，启动器拒绝监听非回环地址；在可信网络上可以设 `PI_WEB_ALLOW_UNAUTHENTICATED=1` 强制启动，启动时会打印警告。桌面 App 不受影响：它只绑定回环地址，并用每进程 token 认证 WebView。

### 启动桌面开发模式

```bash
npm run desktop:dev
```

该命令会启动现有 Next.js 开发服务器，并使用 Tauri 原生窗口打开页面，不生成安装包。

### 常用检查

```bash
# Node 测试（与 CI 同步门禁完全一致，含 components/ 测试）
npm test

# TypeScript
node_modules/.bin/tsc --noEmit

# ESLint 与品牌保护测试
npm run lint

# 与 pi-web 上游的偏离度：区分「样式类」与「结构类」改动
npm run drift

# Rust/Tauri
cargo fmt --check --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings

# 检查打包组件是否与最新稳定 Release 一致
npm run release:verify
```

`release:verify` 会访问 GitHub，并要求内置的 `pi`、`pi-web` 精确匹配各自最新稳定 Release，同时检查组件清单是否与实际依赖一致。

## 桌面打包

```bash
npm run desktop:build
```

桌面构建流程会：

1. 在隔离目录中生成 Next.js standalone 服务。
2. 打包当前架构的 Node.js runtime。
3. 将服务和运行时作为 Tauri Resources 放入 App。
4. 为 Apple Silicon 和 Intel Mac 生成 `.app`、`.dmg` 和 updater 产物；在 Windows x64 上生成 NSIS `-setup.exe` 和 updater 产物。

## 上游同步与发布

合并上游改动前请核对[维护边界](./docs/ownership-boundaries.md)。本分支的 Windows 安装程序在签名机上本地构建，沿用 `desktop-v*` 通道。上游发布工作流受仓库条件限制。详见 [FORK.md](./FORK.md)。

## 项目结构

```text
app/
  api/                  Next.js API：Agent、会话、模型、文件和更新检查
components/             页面、聊天、侧边栏、设置和版本提醒
hooks/                  会话流、音频、拖放、主题等客户端状态
lib/                    AgentSession、HTTP 代理、会话读取、文件安全和升级逻辑
scripts/                桌面打包、组件版本同步和 Release 校验脚本
src-tauri/
  capabilities/         Tauri 权限配置
  resources/            桌面资源与组件版本清单
  src/                   桌面窗口、本地服务和 updater 注册
.github/workflows/      组件同步与桌面 Release 自动化
instrumentation.ts     Next.js 服务端 HTTP 代理初始化
```

## 相关文档

- [维护边界说明](./docs/ownership-boundaries.md) — 与 `pi-web` 上游的分工、改共享文件的规则、自动同步的判定逻辑
- [桌面升级与发布说明](./docs/desktop-updates.md)
- [Git Worktree 使用说明](./docs/worktrees.zh-CN.md)
- [Pi Session 与项目架构说明](./AGENTS.md)

## 署名与许可证

Pi Agent 的桌面集成由 `pi-agent-desktop` 提供，核心能力和 Web 界面分别来自 [earendil-works/pi](https://github.com/earendil-works/pi) 与 [agegr/pi-web](https://github.com/agegr/pi-web)。感谢这些项目及其贡献者。

本仓库根目录代码遵循 [`LICENSE`](./LICENSE) 中的 MIT License。三个组成项目的代码和依赖同时受各自仓库许可证约束；复制、修改或重新分发时请保留相应版权与许可声明。
