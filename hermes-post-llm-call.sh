#!/usr/bin/env bash
# Hermes post_llm_call hook — 每轮 turn 结束时把 user/assistant 对话碎片实时写入大强记忆系统 Layer 4
#
# 对等关系：
#   OpenClaw: fs.watch 监听 sessions/*.jsonl → raw_fragments
#   Hermes:   turn_finalizer 的 post_llm_call hook → raw_fragments
#   触发点见 agent/turn_finalizer.py:616（Hermes 源码注释：此 hook 用于
#   "persist conversation data (e.g. sync to an external memory system)"）
#
# 2026-10-22：改为后台执行 + 立即返回。
#   post_llm_call 是同步阻塞在 turn 收尾的，LanceDB 初始化要几秒，
#   不能拖慢强子每轮响应。碎片写入是 fire-and-forget，失败只记日志。
#
# payload 字段: hook_event_name, session_id, task_id, turn_id,
#              user_message, assistant_response, conversation_history, model, platform

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG_DIR="$HERE/logs"
mkdir -p "$LOG_DIR"

# dotenv v17 会往 stdout 打 "◇ injected env (N)..." 横幅，静默掉
export DOTENV_CONFIG_QUIET=true

# 把 stdin payload 落临时文件（后台进程无法继承管道）
TMP_PAYLOAD="$(mktemp "${TMPDIR:-/tmp}/hermes-postllm.XXXXXX")"
cat > "$TMP_PAYLOAD"

# 后台执行，立刻返回，不阻塞 Hermes turn
nohup node "$HERE/hermes-post-llm-call.mjs" < "$TMP_PAYLOAD" \
  >> "$LOG_DIR/hermes-post-llm-call.log" 2>&1 &
disown 2>/dev/null || true

# 清理 30 天前的去重标记 + 旧日志，避免无限累积
find "$HERE/hermes-seen" -name "*.done" -mtime +30 -delete 2>/dev/null || true
find "$LOG_DIR" -name "hermes-*.log" -mtime +14 -delete 2>/dev/null || true

# Hermes 要求 hook stdout 是合法 JSON 或空；这里什么都不输出
exit 0
