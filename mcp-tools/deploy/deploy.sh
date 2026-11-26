#!/usr/bin/env bash
# 在开发机上运行：把 mcp-tools 同步到 Spark A 的 ~/luna-mcp，导出阀门，构建并启动容器。
#   bash mcp-tools/deploy/deploy.sh            # 默认 luna@10.0.0.11
#   SPARK=luna@192.168.1.11 bash mcp-tools/deploy/deploy.sh
set -euo pipefail
SPARK="${SPARK:-luna@10.0.0.11}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"

echo "== 同步代码到 $SPARK:~/luna-mcp"
ssh "$SPARK" 'mkdir -p ~/luna-mcp'
tar -C "$HERE" --exclude .venv --exclude data --exclude __pycache__ --exclude valves.local.json -cf - . | ssh "$SPARK" 'tar -C ~/luna-mcp -xf -'

echo "== 从 Open WebUI 数据库导出阀门（含密钥）→ ~/luna-mcp/valves.local.json"
ssh "$SPARK" 'cd ~/luna-mcp && python3 deploy/export_valves.py ~/ai/open-webui/data/webui.db > valves.local.json && wc -c valves.local.json'

echo "== 构建并启动容器 luna-mcp（:8800）"
ssh "$SPARK" 'cd ~/luna-mcp && docker compose -f compose.luna-mcp.yaml up -d --build 2>&1 | tail -5'

echo "== 健康检查"
ssh "$SPARK" 'sleep 3; curl -s -m 10 http://127.0.0.1:8800/health; echo'
