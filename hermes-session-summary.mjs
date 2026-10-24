/**
 * Hermes on_session_end → 大强记忆系统会话摘要（session_summaries 表）
 *
 * 修复要点（2026-10-22）：
 *   旧实现扫 ~/.hermes/sessions/*.jsonl 取 mtime 最新，但 Hermes 自 2026-05-31
 *   起已不再写 jsonl（真实会话全在 ~/.hermes/state.db 的 sessions/messages 表），
 *   导致每次都在摘要几个月前的老对话。
 *   现改为按 payload 里的 session_id 直接查 state.db。
 *
 * stdin: Hermes shell hook payload JSON（见 agent/hook 触发点）
 */

import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const require = createRequire("/Users/edwin/Project/memory-system/");
const { getMemorySystem } = require("/Users/edwin/Project/memory-system/dist/index.js");

const HERMES_DB = "/Users/edwin/.hermes/state.db";
const MIN_MESSAGES = 3;
const MIN_CONTENT_LEN = 10;

function log(msg) {
  process.stderr.write("[HM] " + msg + "\n");
}

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

// Hermes _serialize_payload (shell_hooks.py:742) 把所有非顶层字段塞进 extra 子对象；
// session_id 在顶层，但兼容读 extra.session_id 兜底。
function pickField(payload, ...keys) {
  for (const k of keys) {
    const v = payload?.[k];
    if (v) return v;
    const ev = payload?.extra?.[k];
    if (ev) return ev;
  }
  return "";
}

/** 用 sqlite3 CLI 查 state.db 的 messages 表（-json 输出，安全处理多行内容） */
function fetchMessages(sessionId) {
  const sql =
    "SELECT role, content, timestamp FROM messages " +
    "WHERE session_id = " + sqliteQuote(sessionId) + " " +
    "AND role IN ('user','assistant') " +
    "AND content IS NOT NULL AND length(content) >= " + MIN_CONTENT_LEN + " " +
    "ORDER BY timestamp ASC, id ASC";
  const out = execFileSync("sqlite3", ["-json", HERMES_DB, sql], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!out.trim()) return [];
  try {
    return JSON.parse(out);
  } catch {
    return [];
  }
}

function sqliteQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

async function main() {
  let payload;
  try {
    payload = JSON.parse(readStdin());
  } catch {
    log("payload 解析失败");
    return;
  }

  const sessionId = pickField(payload, "session_id");
  if (!sessionId) {
    log("无 session_id，跳过");
    return;
  }

  const rows = fetchMessages(sessionId);
  if (!rows || rows.length < MIN_MESSAGES) {
    log("Session " + sessionId + " 消息太少 (" + (rows ? rows.length : 0) + ")，跳过");
    return;
  }

  const messages = rows.map((r) => ({
    role: r.role,
    text: String(r.content || "").trim(),
    timestamp: Math.round(Number(r.timestamp) * 1000),
  })).filter((m) => m.text.length >= MIN_CONTENT_LEN);

  if (messages.length < MIN_MESSAGES) {
    log("有效消息太少 (" + messages.length + ")，跳过");
    return;
  }

  const startTime = messages[0].timestamp;
  const endTime = messages[messages.length - 1].timestamp;
  const durationSecs = Math.max(0, Math.round((endTime - startTime) / 1000));

  let ms;
  try {
    ms = await getMemorySystem();
  } catch (e) {
    log("memory-system 初始化失败: " + (e && e.message));
    return;
  }

  try {
    const result = await ms.generateSessionSummary(messages, sessionId, durationSecs, startTime);
    if (result) {
      log("✓ Session 摘要 (" + messages.length + " 条消息, " + durationSecs + "s)");
      log("  内容: " + String(result.summary || "").substring(0, 100));
      if (result.topics && result.topics.length) log("  话题: " + result.topics.join(", "));
    } else {
      log("✗ 摘要未生成（generateSessionSummary 返回空）");
    }
  } catch (e) {
    log("✗ 摘要生成失败: " + (e && e.message));
  } finally {
    try {
      await ms.close();
    } catch {
      /* ignore */
    }
  }
}

main().catch((e) => {
  log("未捕获错误: " + (e && e.message));
  process.exit(0);
});
