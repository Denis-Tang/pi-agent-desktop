# Pi × Tbrain 最小闭环基准

2026-10-29，Windows，Node 24.14.0，Pi SDK 1.4.0，Tbrain 0.6.7，Basic Memory 0.24.1。
本轮用于验证项目事实召回、跨会话接续及 Pi 后台卡顿，属于小规模人工语料试验。
所有笔记和 Pi 会话使用隔离目录，不读取生产知识库，也不复制模型凭据。

## 结果

| 检查 | Tbrain | Basic Memory text | Basic Memory hybrid |
|---|---:|---:|---:|
| 有答案题 Hit@5 | 10/10 | 8/10 | 9/10 |
| 有答案题平均 Recall@5 | 100% | 80% | 90% |
| 无答案题仍返回结果 | 0/2 | 0/2 | 2/2 |

Hit@5 表示前五条包含至少一条标准答案笔记；Recall@5 先计算每题召回的标准答案比例，再按题平均。
“无答案题仍返回结果”只是返回行为，不能等同于模型编造答案；向量近邻检索本身通常会返回最近的笔记。

两个项目各 8 条笔记，内容来自 Pi/Tbrain 的真实开发约定，查询为中文、英文及混合表达。
Tbrain 通过 `service.search` 测完整刷新和摘录，每题三次；12 题的逐题中位数再取中位为 **42.97 ms**。
Basic Memory 使用官方 CLI、本地 SQLite、相同标题和正文；hybrid 使用本地 FastEmbed `bge-small-en-v1.5`、384 维及 sqlite-vec。
text 和 hybrid 均实际执行，未调用付费嵌入服务。CLI 冷启动耗时包含进程、应用初始化等，不能与 Tbrain 的进程内计时比较。

| 查询 | 标准答案键 | Tbrain 前五条 | BM text 前五条 | BM hybrid 前五条 |
|---|---|---|---|---|
| prompt preflight timeout | timeout | timeout | timeout | timeout |
| 改名后磁盘变了界面还是旧名 | rename | rename, ui, theme, commit | 空 | theme, build, ui, commit, group |
| Windows projectKey path | group | group | group | group, build, theme, commit |
| 代码质量修复的提交号 | commit | commit | 空 | commit, mcp, build, ui, theme |
| live manager rename 和 prompt preflight | rename, timeout | rename, timeout | rename, timeout | rename, timeout |
| Markdown SQLite 唯一事实源 | store | store, prompt, index, projects, update | store | store, prompt, index, update, hook |
| save ok=false written rejected | save | save, handoff, prompt, index, projects | save | save, update, hook, handoff, prompt |
| resume session_id handoff | handoff | handoff, unlabeled, prompt, index, projects | handoff | handoff |
| 三轮写文件跑测试保存提醒 | hook | hook, save | hook | hook, index, prompt, save, projects |
| bootstrap search save resume 四个工具 | handoff | handoff, save, index | handoff | handoff, hook, prompt, index, update |
| 不存在的Nebula47消息中间件 | 空 | 空 | 空 | build, commit, mcp, ui, group |
| 雷霆阿波罗27财务结算 | 空 | 空 | 空 | hook, index, prompt, projects, update |

答案键和完整语料见 `scripts/bench-tbrain.py`。`unlabeled` 是 Tbrain 创建的读者会话，不计为相关笔记。
核对题意后，第十题去掉了最初误标的 `index`：该笔记只说明检索顺序，没有列出四个工具；返回排名未改动，三方统一重算。

## DeepSeek 实际问答

模型来自现有 `Ollama/deepseek-v4.1-flash` 配置，通过 Pi `ModelRuntime` 使用凭据。
使用真实 SDK 会话、`AgentSessionWrapper` 和已安装的 Tbrain 扩展，关闭自动重试和压缩，每次请求最多输出 512 token。
顺序为无记忆、Tbrain、Tbrain、无记忆。问题要求给出提交号、限时覆盖阶段、Windows 项目分组键、活跃会话改名入口。

| 会话 | 正确字段 | 模型请求 | 未缓存输入 | 缓存读取 | 输出 | 总耗时 ms | 最大后台停顿 ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| no-memory-1 | 0/4 | 1 | 543 | 0 | 129 | 4050 | 160 |
| tbrain-1 | 4/4 | 2 | 8336 | 1932 | 264 | 9661 | 2707 |
| tbrain-2 | 4/4 | 3 | 7970 | 8192 | 263 | 12585 | 1638 |
| no-memory-2 | 0/4 | 5 | 1395 | 2290 | 266 | 6936 | 20 |

两次无记忆最终均为 unknown；第二次曾尝试 6 次未暴露的 bash/read 工具，收到 Tool not found 后才回答。
两次 Tbrain 分别成功调用 4 次和 3 次 search，最终答案均覆盖四项标准事实。
本轮 Tbrain 消耗了更多上下文和时间，换来了有依据的答案，不能据此宣称减少 token 或加快模型。

缓存比例按 `cacheRead / (input + cacheRead)` 计算：四组依次为 0%、18.8%、50.7%、62.1%。
这是供应商报告的模型提示词缓存，和 Tbrain 召回率是不同指标。请求长度、轮次和顺序不同，不宜用这四个比例判断 Tbrain 的缓存收益。

跨会话：producer 经 3 轮输入调用 save，receiver 成功 resume，返回中含正确交接代号和下一步。
首次 receiver 的最后一次模型请求被基准自身的 16 次上限拦截；这是测试脚本限制，没有计成 Pi 或供应商故障。
随后在原 receiver 记录上补 1 次请求，模型正确返回 `HANDOFF-60448d31` 和“运行12题召回基准并核对逐题答案”，两项均正确。
因此保存、跨会话读取和模型读取接续内容均验证通过；这不是一次未中断的全自动接续通过率。

总共 **17 次真实模型请求**：未缓存输入 25783、缓存读取 18294、输出 1144 token。
供应商配置没有有效单价，SDK cost 为零不能解释为免费，未估算金额。未观察到供应商错误或运行超时。
首次脚本漏调 `wrapper.start()`，事件采集为空；以上首次数据从隔离 JSONL 恢复，复测已补上启动订阅并修正请求计数，未重跑整组付费请求。

## 卡顿修复

Tbrain Pi 扩展原先使用 `execFileSync`，每次 Hook/工具执行都会阻塞 Pi 后台事件循环。
改为 `execFile` 并逐层 await，保留 stdin JSON、超时、窗口隐藏、工具输出和 Hook 错误处理。
改动已经写入源码和已安装扩展，安装扩展原文件保留 `.bak`。

不用模型，按固定顺序执行旧版三轮、新版三轮；每轮包含 input、search、agent_end（Stop 和 Context）。
调用实际安装的 Tbrain CLI，在相同隔离项目测 `monitorEventLoopDelay`，分辨率 10 ms。

| 版本 | 三轮耗时 ms | 三轮最大事件循环停顿 ms |
|---|---|---|
| 同步旧版 | 3387 / 2667 / 2742 | 3372 / 2657 / 2730 |
| 异步新版 | 3273 / 2662 / 2696 | 21 / 31 / 27 |

每轮最大停顿的中位数从 2730 ms 降到 27 ms，约降低 99%；总耗时基本相同。
修复消除了已测到的后台阻塞，没有消除 CLI 启动等待。新版实际 DeepSeek 补测最大停顿 101 ms，完成后 running=false。
Tbrain 全量测试 275/275 通过；Pi 先前质量修复全量测试 3101 项，3083 通过、18 跳过、0 失败。

## 复现

在 Pi 源码目录运行，第二个参数指向具备 `.venv/Scripts/python.exe` 的 Tbrain 源码。
第一个参数选全新的临时目录，避免复用上一轮模型保存或已变更的索引。

```powershell
node scripts/bench-tbrain.mjs "$env:TEMP\pi-tbrain-bench-new" 'D:\repos\Tbrain'
# 额外发送付费模型请求，仅在需要时运行；全程最多 20 次请求。
node scripts/bench-tbrain.mjs "$env:TEMP\pi-tbrain-bench-live" 'D:\repos\Tbrain' --live
# 不调用模型，仅测已安装扩展和实际 CLI。
node scripts/bench-tbrain.mjs "$env:TEMP\pi-tbrain-bench-new" 'D:\repos\Tbrain' --ipc "$env:USERPROFILE\.pi\agent\extensions\tbrain.ts"
```

Basic Memory 需要独立的 `uvx`，不增加 Pi npm 依赖。沿用上面的隔离目录：

```powershell
$bench = "$env:TEMP\pi-tbrain-bench-new"
$env:BASIC_MEMORY_CONFIG_DIR = "$bench\basic-memory-config"
$env:BASIC_MEMORY_DEFAULT_SEARCH_TYPE = 'text'
$uvx = "$env:LOCALAPPDATA\hermes\bin\uvx.exe"
& $uvx --prerelease=allow --python 3.13 --from basic-memory==0.24.1 basic-memory project add bench-pi "$bench\basic-corpus\pi" --local
& $uvx --prerelease=allow --python 3.13 --from basic-memory==0.24.1 basic-memory project add bench-tb "$bench\basic-corpus\tb" --local
& 'D:\repos\Tbrain\.venv\Scripts\python.exe' scripts/bench-tbrain.py $bench 'D:\repos\Tbrain' basic-memory $uvx text
& 'D:\repos\Tbrain\.venv\Scripts\python.exe' scripts/bench-tbrain.py $bench 'D:\repos\Tbrain' basic-memory $uvx hybrid
```

完成后删除自己创建的隔离目录。Basic Memory 首次索引会下载本地嵌入模型；本轮没有部署或修改生产 Basic Memory 服务。
实现及配置依据：[Basic Memory 官方项目](https://github.com/basicmachines-co/basic-memory)。

## 适用范围

这 16 条人工笔记和 12 题没有覆盖真实大型知识库，也不是独立盲测；笔记和查询均由本轮作者设计。
比较没有调优 Basic Memory 分词器、嵌入模型或阈值，也没有测竞品的模型问答和跨会话接续。
本轮只证明该最小闭环可用，以及已观察到的同步 IPC 阻塞被修复；不能推导产品总体优劣或所有中断均已解决。
此前 15:28 附近进程重启的触发原因仍未证实。Pi 应用源码修复尚未重新打包安装，现有会话也需 `/reload` 或重新打开才加载新版扩展。
