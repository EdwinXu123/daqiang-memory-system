#!/usr/bin/env bash
# Hermes on_session_end hook — 生成会话摘要写入大强记忆系统 session_summaries 表
#
# 2026-10-22 修复：
#   1) 旧实现读 ~/.hermes/sessions/*.jsonl（最新文件停在 2026-05-31），
#      导致每次都摘要几个月前的老对话。现改为按 session_id 直查 state.db。
#   2) dotenv v17 会往 stdout 打 "◇ injected env (N)..." 横幅，Hermes 解析
#      hook stdout 报 "stdout was not valid JSON"，这里改成后台执行并静默。
#
# stdin JSON payload:
# {
#   "hook_event_name": "on_session_end",
#   "session_id": "...",
#   "task_id": "...", "turn_id": "...",
#   "completed": true, "model": "...", "platform": "..."
# }

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG_DIR="$HERE/logs"
mkdir -p "$LOG_DIR"

# dotenv v17 静默
export DOTENV_CONFIG_QUIET=true

TMP_PAYLOAD="$(mktemp "${TMPDIR:-/tmp}/hermes-sessionsum.XXXXXX")"
cat > "$TMP_PAYLOAD"

# 摘要要调 LLM，可能超过 hook 的 30s timeout；
# 后台执行避免被杀，结果只写日志
nohup node "$HERE/hermes-session-summary.mjs" < "$TMP_PAYLOAD" \
  >> "$LOG_DIR/hermes-session-summary.log" 2>&1 &
disown 2>/dev/null || true

# Hermes 要求 hook stdout 是合法 JSON 或空；这里什么都不输出
exit 0
