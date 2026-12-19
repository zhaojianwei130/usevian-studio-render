#!/bin/sh
# 验收并合并一条任务线：
#   1. 改动必须都在允许的路径前缀内（其余参数），否则停下
#   2. 运行验收命令（第二个参数，在任务线克隆里执行）
#   3. 在任务线里提交全部改动，再合并进主目录的 main
# 用法：merge.sh <编号> "<验收命令>" "<提交标题>" <允许的路径前缀>...
set -e
ID="$1"; CHECK="$2"; TITLE="$3"; shift 3
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIR="$ROOT/.lanes/$ID"
cd "$DIR"
git add -A
# 判断文件是否落在允许的前缀内（不用 case：macOS 自带的 bash 3.2 在 $(...) 里解析不了）
allowed() {
  for p in "$@"; do
    [ "${F#"$p"}" != "$F" ] && return 0
  done
  return 1
}
OUTSIDE=""
# 和克隆时的 main 比：既包括 Codex 自己提交的，也包括暂存区里的
for F in $(git diff --cached --name-only main); do
  allowed "$@" || OUTSIDE="$OUTSIDE $F"
done
if [ -n "$OUTSIDE" ]; then echo "超出负责范围的改动："; echo "$OUTSIDE"; exit 2; fi
echo "改动文件数：$(git diff --cached --name-only main | wc -l | tr -d ' ')"
sh -c "$CHECK"
if ! git diff --cached --quiet; then
  git commit -q -m "$TITLE（$ID）

由 Codex 编写；总负责人复跑范围检查、核对改动范围后提交。

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
fi
cd "$ROOT"
git fetch -q "$DIR" "lane/$ID"
git merge -q --no-ff FETCH_HEAD -m "合并 $ID：$TITLE

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
echo "$ID" >> "$ROOT/.lanes/merged.txt"
git log --oneline -1
