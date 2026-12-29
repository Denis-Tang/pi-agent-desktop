---
name: verify-pi-agent
description: 在 Pi Agent stable 修改前后，无头验收本地对话发送、流式回复、刷新去重和多终端下的页面打开流畅度。复用现有 Playwright 测试，保留每轮日志和截图。
---

# Pi Agent 本地验收

在可信的仓库根目录用 Git Bash 执行。需要 Node ≥ 22.19、npm、Git、tar、Playwright 对应的 Chromium 和可写的仓库父目录；Windows 还需 `pwsh`。缺浏览器时，按 `e2e/README.md` 在依赖与锁文件匹配的环境准备 `npx playwright install chromium`，不要切到有头模式。

```bash
bash .agents/skills/verify-pi-agent/verify.sh
```

改动前后各跑一次，分别记下输出的 `Evidence:`。脚本取**工作区内容而非 HEAD**：已跟踪的普通文件，以及 `app bin components desktop e2e hooks lib public scripts` 内未忽略的新增普通文件。不含其他未跟踪文件和符号链接；若改动依赖它们，先说明覆盖缺口。只在临时副本执行 `npm ci` 和锁文件检查，不复用现有服务、账号或会话。

## 启动与判定

[verify.sh](verify.sh) 在副本里设置 `PI_WEB_DESKTOP_BUILD=1`、`E2E_SERVER_MODE=start`，运行 `node node_modules/next/dist/bin/next build --webpack`，再依次运行 `node e2e/page-open.mjs`、`node e2e/run.mjs`。无需手动启动应用。两者各自用随机的 `127.0.0.1` 端口启动 `next start`，等待 `GET /api/sessions` 成功（120 秒就绪期限）；后者还校验 7 个测试会话、临时 HOME 和遥测关闭。不能只看 Next 的 Ready。

按 [路径索引](features/README.md) 核对本轮 `run.log`。命令退出码为 0、以下两行都在且末尾为 `Temporary removed; exit 0` 才报告通过：

```text
PASS: Tasks and Scheduled open with every kind of stream held
PASS: prompt -> faux model -> SSE stream -> page -> session file -> reload
```

任一步失败即停，未执行的路径不算通过。只覆盖生产构建的 Web 界面和本地服务，不代表真实模型、原生安装包或全量 `npm run test:e2e` 已验证。

## 证据与清理

每轮独占 `test-results/verify-pi-agent-*`，以 `Evidence:` 的确切目录为准。查看 `run.log`、`artifacts/{page-open,e2e}/server.log`、`artifacts/e2e/history-{1280,390}.png`。失败时按执行进度可能还有 `failure.png` 或 `trace.zip`；无头检查，不打开可见窗口。

正常结束或断言失败时，E2E 的 `finally` 关闭浏览器和本轮服务、释放测试终端并删除临时会话。脚本以 `trap cleanup EXIT` 先移出证据，再清理本轮 `Temporary:` 目录（Windows 用 `Remove-Item -LiteralPath $env:VERIFY_TMP -Recurse -Force`）。无需另行清理。若被强制中断，先按本轮日志核实进程归属及确切临时路径，绝不按进程名或通配符清理。
