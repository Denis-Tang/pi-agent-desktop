# 验收路径

下表均由 [verify.sh](../verify.sh) 串行驱动，断言以仓库原有 E2E 为准。

| 用户从哪进 | 怎样驱动 | 看什么结果 |
| --- | --- | --- |
| 本地会话 → 工作区文件 → 任务、定时任务 | `e2e/page-open.mjs` 保持 4 个终端和 `notes.txt` 监听，依次点击 Tasks、Scheduled。 | 稳定连接 ≤ 4，4 个终端共用一条事件流；两次点击后连接集合不变，各加载 0 个脚本、至多 4 次 API 请求。比较 `run.log` 的请求数，不用耗时猜流畅度。 |
| 打开长会话 → 上滚历史 | `e2e/run.mjs` 在 1280px、390px 打开 5,000 条消息的会话，连续上滚加载旧页。 | 首屏接口只返回末尾 50 条，旧页每页 50 条，消息连续、无遗漏或重复，原消息节点保留。截图见 `artifacts/e2e/history-*.png`。 |
| 新对话 → 输入框回车 → 刷新 | `e2e/run.mjs` 最后调用 `e2e/send-reply.mjs` 的 `checkSendReply`。先经 `POST /api/agent/new` 发 `E2E first prompt`，再在输入框发 `E2E second prompt`。 | 本地模拟模型经会话事件流回复，输入框清空并恢复发送；临时 JSONL 中两问两答依序共 4 条，刷新后聊天区每条只出现一次。单独运行 `send-reply.mjs` 不会执行检查。 |
