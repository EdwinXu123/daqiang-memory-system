#!/usr/bin/env bash
# 大强记忆系统统一提交脚本
# 一个仓库里管三块：核心库(src/) + 大强侧 hook(consumers/openclaw-hook) + 强子侧插件(consumers/hermes-plugin)
# 外加三个 skill（skills/）和部署定义（ops/）
#
# 用法：scripts/commit.sh "提交说明"
set -euo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"

if [ $# -lt 1 ]; then
  echo "用法: scripts/commit.sh \"提交说明\"" >&2
  exit 1
fi
MSG="$1"

# ---------- 0. OpenClaw 的 skill 不能走软链（OpenClaw 不跟随目录软链），它是实体副本 ----------
# 以运行中的那份为准，同步回仓库；两边不一致时先同步再提交
LIVE_SKILL="$HOME/.openclaw/agents/main/agent/workshop-skills/daqiang-memory-query"
if [ -d "$LIVE_SKILL" ] && [ ! -L "$LIVE_SKILL" ]; then
  if ! diff -rq --exclude=.DS_Store "$LIVE_SKILL" "$REPO/skills/daqiang-memory-query" >/dev/null 2>&1; then
    echo "[sync] OpenClaw skill 有改动，从运行目录同步回仓库"
    rsync -a --delete --exclude=.DS_Store "$LIVE_SKILL/" "$REPO/skills/daqiang-memory-query/"
  fi
fi

# ---------- 1. 语法检查 ----------
echo "[1/3] 检查核心库 TypeScript ..."
npx --no-install tsc --noEmit

echo "[2/3] 检查 hook JS ..."
for f in consumers/openclaw-hook/handler.js consumers/openclaw-hook/filters.js \
         consumers/openclaw-hook/hermes-post-llm-call.mjs; do
  node --check "$f"
done

echo "[3/3] 检查 Hermes 插件 Python ..."
python3 -m py_compile consumers/hermes-plugin/__init__.py

# ---------- 2. 提交 ----------
git add -A
if git diff --cached --quiet; then
  echo "没有要提交的改动"
  exit 0
fi

# 改了 src/ 就顺手重新构建（dist/ 不入库，但运行中的进程读的是 dist/）
if git diff --cached --name-only | grep -q '^src/'; then
  echo "[build] src/ 有改动，重新构建 dist/ ..."
  npm run build
fi

git status --short
git commit -q -m "$MSG"
echo "已提交: $(git log --oneline -1)"

# 推送到 GitHub 私有仓库备份（失败不影响本地提交）
if git remote get-url origin >/dev/null 2>&1; then
  if git push -q origin HEAD 2>/dev/null; then
    echo "已推送: origin/$(git branch --show-current)"
  else
    echo "⚠️  推送失败（本地提交已完成），联网后手动 git push 即可"
  fi
fi
