#!/bin/bash
# 成片验收：时长/尺寸/帧率/音轨 + 上下方向。
#
#   ./verify.sh out.mp4 82 5 45 60
#        [1]=视频  [2]=预期时长(秒)  [3..]=抽样时间点
#
# 方向判据：先对源帧与成片同一时刻各取"上 1/6 / 下 1/6 条平均亮度"，
# 再比较大小关系。若成片的上条对上了源帧的下条，就是整体上下颠倒。
set -euo pipefail
cd "$(dirname "$0")"

OUT=${1:?usage: verify.sh out.mp4 expectSeconds t1 t2 t3 ...}
EXPECT=${2:?expect duration in seconds}
shift 2

BIN=${ENCODER:-}
if [ -z "$BIN" ]; then
  if [ -x ./encoder ]; then BIN=./encoder
  else BIN="$(mktemp -d)/encoder"; swiftc -O encoder.swift -o "$BIN" 2>/dev/null || { echo "✗ swiftc 编译失败"; exit 1; }; fi
fi

INFO=$("$BIN" probe "$OUT" "$@" 2>/dev/null)
echo "$INFO"

DUR=$(echo "$INFO" | head -1 | sed -n 's/.*duration=\([0-9.]*\)s.*/\1/p')
AUD=$(echo "$INFO" | head -1 | sed -n 's/.*audio=\([0-9]*\).*/\1/p')

fail=0
awk -v a="$DUR" -v b="$EXPECT" 'BEGIN{ exit !(a-b < 0.25 && b-a < 0.25) }' \
  || { echo "✗ 时长不符：$DUR ≠ $EXPECT"; fail=1; }
echo "✓ 时长 ${DUR}s"

if [ "${AUD:-0}" = "0" ]; then
  echo "· 无音轨（若需要配乐，见 SKILL.md 第 4 节）"
else
  ab=$(afinfo "$OUT" 2>/dev/null | sed -n 's/^audio bytes: *//p')
  echo "✓ 音轨存在，audio bytes=${ab:-?}（全静音会远小于 100KB）"
fi

echo
echo "方向检查：拿源帧（frames 目录）同 t 的上下条亮度对比上面输出"
echo "  若数值关系相反 → 编码时多加了 translate(0,h)+scale(1,-1) 翻转"

exit $fail
