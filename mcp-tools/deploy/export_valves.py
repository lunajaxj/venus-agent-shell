#!/usr/bin/env python3
"""
在 Spark A 上运行：把 Open WebUI 数据库里各工具已保存的阀门（含沙箱 token、文件中继 token）
导出为 valves.local.json，供 Luna MCP 服务使用。

用法（Spark A 上）：
    python3 deploy/export_valves.py ~/ai/open-webui/data/webui.db > valves.local.json
"""
import json
import sqlite3
import sys

db = sys.argv[1] if len(sys.argv) > 1 else "/home/luna/ai/open-webui/data/webui.db"
c = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
out = {}
for tid, valves in c.execute("select id, valves from tool"):
    try:
        v = json.loads(valves) if valves else {}
    except Exception:
        v = {}
    if v:
        out[tid] = v
print(json.dumps(out, ensure_ascii=False, indent=2))
