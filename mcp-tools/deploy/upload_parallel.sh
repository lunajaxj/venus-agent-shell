#!/usr/bin/env bash
# 多流并行断点续传上传（ZeroTier 中继单流只有几十 KB/s，多开几条流能成倍提速）
#   bash mcp-tools/deploy/upload_parallel.sh <本地文件> <远端路径> [流数=8]
# 流数别超过 10：Spark 的 sshd 默认 MaxStartups 10，同时开太多连接会被直接断开（16 路时日志里大量 Connection closed）
# 文件按流数切块，每块各自按远端已有大小续传；全部传完后在远端拼接并校验 sha512。
set -uo pipefail
SPARK="${SPARK:-luna@10.0.0.11}"
SRC="$1"; DST="$2"; N="${3:-8}"
SIZE=$(stat -c %s "$SRC")
CHUNK=$(( (SIZE + N - 1) / N ))
PARTS="$DST.parts"
SSH=(ssh -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 "$SPARK")
"${SSH[@]}" "mkdir -p $PARTS" || exit 1

upload_piece() {
  local i=$1 off=$(( $1 * CHUNK )) len
  len=$(( SIZE - off )); [ "$len" -gt "$CHUNK" ] && len=$CHUNK
  [ "$len" -le 0 ] && return 0
  local dst="$PARTS/p$i"
  for try in $(seq 1 200); do
    local have
    have=$("${SSH[@]}" "stat -c %s $dst 2>/dev/null || echo 0") || { sleep 10; continue; }
    [ "$have" -ge "$len" ] && return 0
    # 按偏移写（不是追加）：断线后远端旧的写入进程可能还没退出，追加会把同一段写两遍（10-18 实际发生过，多出 480 KB）；
    # 按位置写时，旧进程写的也是同一位置的同样字节，不会错位
    tail -c +$(( off + have + 1 )) "$SRC" | head -c $(( len - have )) | "${SSH[@]}" "dd of=$dst bs=64K seek=$have oflag=seek_bytes conv=notrunc status=none" || true
    sleep 3
  done
  return 1
}

echo "== $(basename "$SRC")：$SIZE 字节，$N 流，每块 $CHUNK"
T0=$(date +%s)
for i in $(seq 0 $((N - 1))); do upload_piece "$i" & done
# 进度
while true; do
  sleep 20
  DONE=$("${SSH[@]}" "cat $(for i in $(seq 0 $((N-1))); do printf '%s ' "$PARTS/p$i"; done) 2>/dev/null | wc -c") || DONE=0
  echo "  $(date +%T) 已传 $(( DONE / 1024 / 1024 )) MB / $(( SIZE / 1024 / 1024 )) MB，$(( DONE / 1024 / ($(date +%s) - T0 + 1) )) KB/s"
  jobs -r | grep -q . || break
done
wait
# 拼接 + 校验
"${SSH[@]}" "cat $(for i in $(seq 0 $((N-1))); do printf '%s ' "$PARTS/p$i"; done) > $DST && rm -rf $PARTS"
WANT=$(sha512sum "$SRC" | cut -d' ' -f1)
GOT=$("${SSH[@]}" "sha512sum $DST | cut -d' ' -f1")
if [ "$WANT" = "$GOT" ]; then echo "UPLOAD_OK $DST"; else echo "UPLOAD_BAD sha512 不一致"; exit 3; fi
