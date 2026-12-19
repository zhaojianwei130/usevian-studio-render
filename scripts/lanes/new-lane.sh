#!/bin/sh
# 给一条任务线建独立的克隆：.lanes/<编号>，分支 lane/<编号>，依赖装好（离线）。
# 用独立克隆而不是 git worktree：每条线有自己的 .git，互不影响；合并时在主目录 git fetch .lanes/<编号>。
# 用法：sh scripts/lanes/new-lane.sh w1-l01
set -e
ID="$1"
[ -n "$ID" ] || { echo "用法：new-lane.sh <编号>"; exit 1; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIR="$ROOT/.lanes/$ID"
[ ! -e "$DIR" ] || { echo "$DIR 已存在"; exit 1; }
mkdir -p "$ROOT/.lanes"
git clone -q "$ROOT" "$DIR"
cd "$DIR"
git checkout -q -b "lane/$ID"
pnpm install --offline --frozen-lockfile >/dev/null
echo "$DIR"
