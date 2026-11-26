#!/usr/bin/env bash
# 在开发机上运行：把 dist/ 里的安装包和 latest.yml 发布到 Spark A 的更新目录，客户端启动时就会提示更新。
#   bash mcp-tools/deploy/publish.sh            # 先 npm run dist 再执行
#   MIN_VERSION=0.2.0 bash mcp-tools/deploy/publish.sh   # 顺便指定"低于此版本不能用"（默认 = 最新版）
set -euo pipefail
SPARK="${SPARK:-luna@10.0.0.11}"
HERE="$(cd "$(dirname "$0")/../.." && pwd)"
DIST="$HERE/dist"
[[ -f "$DIST/latest.yml" ]] || { echo "没有 dist/latest.yml，先运行 npm run dist" >&2; exit 2; }
VER=$(grep -E "^version:" "$DIST/latest.yml" | awk '{print $2}')
echo "== 发布 Venus $VER 到 $SPARK"
ssh "$SPARK" 'mkdir -p ~/ai/open-webui/data/luna/updates'
# ZeroTier 传 100MB 常断，安装包按远端已有大小续传：断了就从断点接着追加，直到大小一致、sha512 和 latest.yml 一致
upload_resume() {
  local src="$1" dst="$2" size have
  size=$(stat -c %s "$src")
  for i in $(seq 1 40); do
    have=$(ssh -o ConnectTimeout=20 "$SPARK" "stat -c %s $dst 2>/dev/null || echo 0") || have=0
    [[ "$have" == "$size" ]] && return 0
    if [[ "$have" -gt "$size" ]]; then ssh "$SPARK" "rm -f $dst"; have=0; fi
    echo "  续传 $(basename "$src")：$have / $size"
    tail -c +$((have + 1)) "$src" | ssh -o ConnectTimeout=20 "$SPARK" "cat >> $dst" || true
    sleep 5
  done
  return 1
}
REMOTE_EXE="~/ai/open-webui/data/luna/updates/Venus-Setup-$VER.exe"
upload_resume "$DIST/Venus-Setup-$VER.exe" "$REMOTE_EXE"
WANT=$(grep -E "^sha512:" "$DIST/latest.yml" | awk '{print $2}')
GOT=$(ssh "$SPARK" "sha512sum $REMOTE_EXE | cut -d' ' -f1 | xxd -r -p | base64 -w0")
[[ "$WANT" == "$GOT" ]] || { echo "sha512 不一致，远端文件损坏，请删除后重试：$REMOTE_EXE" >&2; exit 3; }
echo "  安装包校验通过"
# 先传安装包和 blockmap，最后才放 latest.yml，避免客户端在传完前就去下载
scp "$DIST/Venus-Setup-$VER.exe.blockmap" "$SPARK:~/ai/open-webui/data/luna/updates/"
scp "$DIST/latest.yml" "$SPARK:~/ai/open-webui/data/luna/updates/"
if [[ -n "${MIN_VERSION:-}" ]]; then ssh "$SPARK" "echo '$MIN_VERSION' > ~/ai/open-webui/data/luna/updates/min-version.txt"; fi
# 只保留最近 3 个版本的安装包
ssh "$SPARK" 'cd ~/ai/open-webui/data/luna/updates && ls -t Venus-Setup-*.exe 2>/dev/null | tail -n +4 | xargs -r rm -f; ls -la'
echo "== 客户端检查地址：http://10.0.0.11:8800/updates/info"
curl -s -m 10 http://10.0.0.11:8800/updates/info; echo
