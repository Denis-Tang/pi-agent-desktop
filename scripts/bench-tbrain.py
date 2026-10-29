"""Small, isolated memory benchmark corpus. Called by bench-tbrain.mjs."""
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys
import time
import uuid

root, repository = map(Path, sys.argv[1:3])
sys.path.insert(0, str(repository / "src"))
os.environ["TBRAIN_HOME"] = str(root / "tbrain-home")
from tbrain.service import TbrainService

NOTES = [
    ("pi", "timeout", "任务限时 timeout prompt preflight", "Pi 定时任务的限时从创建会话之前开始，包括会话命名和 prompt preflight；超时后才创建的会话不再发送任务。"),
    ("pi", "rename", "会话改名 live manager session rename", "已落盘但仍活跃的会话改名通过 live manager 写入，不另开磁盘管理器；详情和磁盘名称保持一致。"),
    ("pi", "group", "Windows projectKey 项目分组", "Windows 项目按服务器 projectKey 合并，路径大小写及分隔符不同也归为一个项目，展示路径保持原样。"),
    ("pi", "commit", "代码质量修复提交", "Pi 代码质量修复的本地提交是 2bf1231。提交包含任务超时、会话改名、项目分组、会话树和死代码清理，未推送。"),
    ("tb", "store", "Markdown SQLite 唯一事实源", "Tbrain 的 Markdown 是唯一事实源，SQLite FTS 和 jieba 只负责检索索引；Tbrain 不需要模型密钥。"),
    ("tb", "save", "save ok=false written rejected", "save 返回 ok=false 时，written 列出的部分已保存，只补交 rejected；待整理不等于校验通过，不能重交整批。"),
    ("tb", "handoff", "resume session_id 跨会话 handoff", "Tbrain 四个工具是 bootstrap、search、save、resume。新会话跨会话接续需显式 resume；session_id 使用宿主前缀和稳定原生会话ID。"),
    ("tb", "hook", "三轮写文件跑测试保存提醒", "Pi 扩展按三轮用户输入、edit/write 或测试结果安排下轮保存提醒；压缩完成后请求保存续跑。"),
    ("pi", "ui", "侧栏会话树", "Pi 侧栏会话树按子Agent relation 和 fork 头部 parentSessionId 嵌套；界面和测试复用同一辅助函数。"),
    ("pi", "theme", "界面外观", "Pi 外观有花瓣、薄雾、草地、黄昏、纯色背景，明暗模式独立选择；应用菜单复用 app-menu。"),
    ("pi", "build", "桌面开发构建", "开发期间不能 next build 污染 .next；桌面打包使用独立 .next-desktop 目录，启动时清除宿主私有Next配置。"),
    ("pi", "mcp", "只读工具", "Pi 只读工具包含 read、grep、find、ls；MCP 工具需要服务器声明 readOnlyHint 才能在只读会话执行。"),
    ("tb", "projects", "项目路由", "Tbrain 按配置的工作目录匹配项目，配置父子项目，跨Agent在同一项目接续，不迁移聊天窗口。"),
    ("tb", "update", "桌面升级", "Tbrain 升级读取发布附件 latest.json，入口指向 current，保留版本供回退；升级不改宿主模型配置。"),
    ("tb", "prompt", "项目提示词", "Tbrain 项目提示词只替换变化的节；用户补充区和手改内容不覆盖，硬规则必须带用户指令来源。"),
    ("tb", "index", "中文检索", "Tbrain search 按本项目、公共池、独立会话池顺序检索，最多返回5条，并附来源路径和更新时间。"),
]
QUERIES = [
    ("pi", "prompt preflight timeout", ["timeout"]),
    ("pi", "改名后磁盘变了界面还是旧名", ["rename"]),
    ("pi", "Windows projectKey path", ["group"]),
    ("pi", "代码质量修复的提交号", ["commit"]),
    ("pi", "live manager rename 和 prompt preflight", ["rename", "timeout"]),
    ("tb", "Markdown SQLite 唯一事实源", ["store"]),
    ("tb", "save ok=false written rejected", ["save"]),
    ("tb", "resume session_id handoff", ["handoff"]),
    ("tb", "三轮写文件跑测试保存提醒", ["hook"]),
    ("tb", "bootstrap search save resume 四个工具", ["handoff"]),
    ("pi", "不存在的Nebula47消息中间件", []),
    ("tb", "雷霆阿波罗27财务结算", []),
]

service = TbrainService(root / "tbrain-home", vault=root / "vault")
if sys.argv[3] == "basic-memory":
    manifest = json.loads((root / "corpus.json").read_text(encoding="utf-8"))
    os.environ["BASIC_MEMORY_CONFIG_DIR"] = str(root / "basic-memory-config")
    os.environ["BASIC_MEMORY_DEFAULT_SEARCH_TYPE"] = "text"
    uvx = sys.argv[4]
    mode = sys.argv[5] if len(sys.argv) > 5 else "text"
    if mode not in ("text", "hybrid"):
        raise ValueError("Basic Memory mode must be text or hybrid")
    rows = []
    for item in manifest["queries"]:
        command = [uvx, "--prerelease=allow", "--python", "3.13", "--from", "basic-memory==0.24.1", "basic-memory", "tool", "search-notes", item["query"], "--project", "bench-" + item["project"], "--page-size", "5", "--json", "--local"]
        if mode == "hybrid":
            command.append("--hybrid")
        start = time.perf_counter()
        response = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", check=True)
        result = json.loads(response.stdout)
        hits = list(dict.fromkeys(row["permalink"] for row in result["results"]))
        rows.append({**item, "hits": hits, "cli_ms": round((time.perf_counter() - start) * 1000, 2)})
    report = {"backend": f"Basic Memory 0.24.1 {mode} search (local)", "rows": rows}
    (root / f"basic-memory-{mode}.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False))
elif sys.argv[3] == "seed":
    service.settings.update({"vault_path": str(root / "vault"), "timezone": "Asia/Shanghai", "ntp_enabled": False})
    service.reset_vault()
    for project in ("pi", "tb"):
        work = root / "work" / project
        work.mkdir(parents=True, exist_ok=True)
        service.configure_project(f"bench-{project}", [str(work)])
    notes = []
    for project, key, title, body in NOTES:
        native_id = str(uuid.uuid5(uuid.NAMESPACE_URL, "pi-tbrain-bench/" + project + "/" + key))
        session_id = "pi:" + native_id
        work = root / "work" / project
        service.hook("pi", {"hook_event_name": "UserPromptSubmit", "session_id": native_id, "cwd": str(work), "prompt": title})
        result = service.save(session_id, [{"op": "append", "section": "decision", "items": [{"text": body + " | 隔离基准事实"}]}])
        if not result["ok"]:
            raise RuntimeError(result)
        note = {"project": project, "key": key, "title": title, "body": body, "session_id": session_id}
        notes.append(note)
        folder = root / "basic-corpus" / project
        folder.mkdir(parents=True, exist_ok=True)
        (folder / f"{key}.md").write_text(f"---\ntitle: {title}\ntype: note\npermalink: {key}\n---\n\n# {title}\n\n{body}\n", encoding="utf-8")
    readers = {}
    for project in ("pi", "tb"):
        sid = "pi:" + str(uuid.uuid4())
        service.bootstrap(sid, "pi", str(root / "work" / project))
        readers[project] = sid
    manifest = {"notes": notes, "queries": [{"project": p, "query": q, "gold": g} for p, q, g in QUERIES], "readers": readers}
    (root / "corpus.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"notes": len(notes), "queries": len(QUERIES)}, ensure_ascii=False))
else:
    manifest = json.loads((root / "corpus.json").read_text(encoding="utf-8"))
    ids = {note["session_id"]: note["key"] for note in manifest["notes"]}
    rows = []
    for item in manifest["queries"]:
        timings = []
        for _ in range(3):
            start = time.perf_counter()
            result = service.search(item["query"], manifest["readers"][item["project"]], 5)
            timings.append((time.perf_counter() - start) * 1000)
        hits = [ids.get(row.get("session_id"), "unlabeled") for row in result["results"]]
        rows.append({**item, "hits": hits, "median_ms": round(statistics.median(timings), 2)})
    print(json.dumps({"backend": "Tbrain service.search (refresh + snippets)", "rows": rows}, ensure_ascii=False))
