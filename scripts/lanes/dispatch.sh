#!/bin/sh
# 把一份任务说明交给 Codex，在该任务线的克隆里后台执行。
# 用法：sh scripts/lanes/dispatch.sh r1-l01 tasks/R1-L01-裁剪与加固.md
# 查看：node "$CODEX_COMPANION" status --cwd .lanes/<编号>；结果：同上，把 status 换成 result。
set -e
ID="$1"; BRIEF="$2"
[ -n "$ID" ] && [ -n "$BRIEF" ] || { echo "用法：dispatch.sh <编号> <任务说明路径>"; exit 1; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIR="$ROOT/.lanes/$ID"
: "${CODEX_COMPANION:=$HOME/.claude/plugins/cache/openai-codex/codex/1.0.6/scripts/codex-companion.mjs}"
[ -f "$DIR/$BRIEF" ] || { echo "找不到 $DIR/$BRIEF"; exit 1; }
cat > "$DIR/.lane-prompt.md" <<PROMPT
你在一个独立的仓库克隆里工作：$DIR（分支 lane/$ID）。这是 Usevian Studio 渲染服务（公开仓库，AGPL-3.0，派生自 ClipForge）的一条并行任务线，同时还有其他任务线在各自的克隆里工作，你只负责自己的这一条。

1. 先完整阅读仓库根目录的 AGENTS.md，里面的硬约束必须遵守。
2. 再完整阅读任务说明 $BRIEF，按它执行到验收通过。
3. 只改任务说明里「你负责的路径」。运行环境没有网络，依赖已经装好。
4. 结束时按 AGENTS.md「交回说明」一节写 HANDBACK.md，并在最后一条消息里给出同样的内容。验收命令的结果照实写，没通过就写没通过。

不需要向我确认，直接开始。遇到任务说明没有覆盖的选择，按最稳妥的做法处理并记录在交回说明里。
PROMPT
cd "$DIR"
node "$CODEX_COMPANION" task --background --write --cwd "$DIR" --prompt-file .lane-prompt.md
