# 改动规则（所有 Agent 必读）

用户只使用**稳定版**。动手之前先读完这一页，再读 [AGENTS.md](AGENTS.md)。

## 1. 只在 `stable` 上做

- GitHub 默认打开的是 `main`，那是 Beta 用的，**不再维护，也不要删**。开工先执行：
  `git fetch origin && git switch -c <分支名> origin/stable`
- 合并请求的目标必须是 `stable`：`gh pr create --base stable`。
- 不要把 `main` 合并进 `stable`，也不要带入远程工作区、SSH/USB、Worker、Swarm、Relay 相关代码。`main` 上有用的修复，逐个提交移植。

## 2. 没跑过就不能写“通过”

- 提交前要跑：`node_modules/.bin/tsc --noEmit`、`npm run lint`、`npm test`。
- 改了界面、会话或接口，还要跑端到端检查。先构建 `PI_WEB_DESKTOP_BUILD=1 node_modules/next/dist/bin/next build --webpack`，再跑 `E2E_SERVER_MODE=start PI_WEB_DESKTOP_BUILD=1 npm run test:e2e`。
- 这条命令遇到第一个失败就停，后面的都没跑。修好后要从头跑完。
- 合并请求里写清楚：跑了哪些、结果如何、哪些没跑和原因。推送后等 CI 出结果，有失败就继续修，不能交付。
- 不许为了通过而删除、跳过或放宽测试。确实要改测试时，说明原来的行为为什么不再需要。

## 3. 容易犯的错（都真实发生过）

- **标题栏**：标题文字要能拖动窗口、双击最大化，不要改成按钮。
- **菜单位置**：用 `offsetWidth` / `offsetHeight` 量尺寸。`getBoundingClientRect()` 在弹出动画中会量小，菜单就盖住原来那一行。
- **共享状态**：未读、置顶、归档、项目名以服务端为准，`localStorage` 只是缓存。旧数据只迁移一次，成功后才能覆盖原来的那份。
- **多个窗口**：同一个会话可能开在两个窗口，也可能被终端里的 pi 续写。写会话文件之前，先确认没有接在旧内容后面（见 `lib/rpc-manager.ts` 的 `evictStaleRpcSession`）。
- **页面打开速度**：不要新增常驻连接，应用级事件走 `lib/app-event-stream.ts`。`e2e/page-open.mjs` 必须通过。
- **搜索**：短词不要去匹配会话 ID 这类随机字符串。

## 4. 范围

- 只做用户要求的事。想加功能、按钮、说明文字或改版，先在合并请求里提出来，不要直接做。
- 一个合并请求只做一件事，方便审查和撤回。
- 修问题要先找到原因，并加一个改之前会失败的测试。

## 5. 不能自行做的事

- 不发布版本、不改版本号、不打标签、不改更新地址和签名。
- 不自行合并进 `stable`，由用户或用户指定的审查者合并。
- 仓库是公开的：不要提交密钥、令牌、个人信息和本机路径。
