/**
 * Hermes post_llm_call → 大强记忆系统 Layer 4 碎片写入
 *
 * 与 OpenClaw save-fragment/handler.js 对等的碎片采集通路：
 *   - OpenClaw: fs.watch 监听 sessions/*.jsonl → raw_fragments
 *   - Hermes:   turn_finalizer 的 post_llm_call hook → raw_fragments
 *
 * stdin: Hermes shell hook payload JSON
 * 见 agent/turn_finalizer.py:616
 */

import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MEMORY_SYSTEM_ROOT = process.env.MEMORY_SYSTEM_ROOT || path.join(os.homedir(), "Project", "memory-system");
const require = createRequire(MEMORY_SYSTEM_ROOT + "/");
const { getMemorySystem } = require(path.join(MEMORY_SYSTEM_ROOT, "dist", "index.js"));

const SEEN_DIR = process.env.HERMES_SEEN_DIR || path.join(os.homedir(), ".openclaw", "workspace", "hooks", "save-fragment", "hermes-seen");
const INTERNAL_MARK = "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>";

function log(msg) {
  process.stderr.write("[HFLC] " + msg + "\n");
}

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

// 过滤规则与 OpenClaw hook 共用同一份实现，避免两边漂移
const requireHere = createRequire(import.meta.url);
const { isHeartbeatOnly, isBackgroundNotice, isNoReply, isJunkBlob } = requireHere("./filters.js");

/** 单条消息该不该丢；返回原因或 null */
function shouldSkipMessage(role, msg) {
  const c = String(msg || "").trim();
  if (!c) return "空内容";
  // 只丢「整条就是心跳」的消息；正文提到 HEARTBEAT 的正常回答要保留
  if (isHeartbeatOnly(c)) return "HEARTBEAT";
  if (role === "user" && /^Read HEARTBEAT\.md if it exists\.?$/i.test(c)) return "HEARTBEAT.md 提示";
  if (role === "user" && isBackgroundNotice(c)) return "后台任务通知";
  if (c.includes(INTERNAL_MARK)) return "内部上下文";
  if (isNoReply(c)) return "NO_REPLY";
  if (isJunkBlob(c)) return "超长无断词内容";
  return null;
}

async function main() {
  const raw = readStdin();
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    log("payload 解析失败，放弃");
    return;
  }

  const sessionId = payload.session_id || "unknown";
  // Hermes _serialize_payload 把所有非顶层字段塞进 extra 子对象
  // (shell_hooks.py:742)，user_message/assistant_response/turn_id 都在 extra 里
  const extra = (payload && payload.extra) || {};
  const turnId = extra.turn_id || "";
  const userMsg = String(extra.user_message || payload.user_message || "");
  const assistantMsg = String(extra.assistant_response || payload.assistant_response || "");
  const ts = Date.now();

  // 去重：同 session + turn 只处理一次（post_llm_call 可能重入）
  fs.mkdirSync(SEEN_DIR, { recursive: true });
  const dedupKey = sessionId + "|" + (turnId || ts);
  const seenFile = path.join(SEEN_DIR, dedupKey.replace(/[^a-zA-Z0-9._-]/g, "_") + ".done");
  if (fs.existsSync(seenFile)) {
    log("该 turn 已处理过，跳过");
    return;
  }

  // 逐半判定：assistant 是 NO_REPLY 时，user 那半照样要存
  const userSkip = shouldSkipMessage("user", userMsg);
  const asstSkip = shouldSkipMessage("assistant", assistantMsg);
  if (userSkip && asstSkip) {
    fs.writeFileSync(seenFile, new Date().toISOString());
    log("跳过(user:" + userSkip + ", assistant:" + asstSkip + ")");
    return;
  }

  let ms;
  try {
    ms = await getMemorySystem();
  } catch (e) {
    log("memory-system 初始化失败: " + (e && e.message));
    return;
  }

  try {
    if (!userSkip) {
      try {
        await ms.saveFragment({
          content: "USER: " + userMsg,
          sessionId,
          from: "user",
          timestamp: ts,
          agent: "hermes",
        });
        log("✓ user 碎片已存 (" + userMsg.length + "字)");
      } catch (e) {
        log("user 碎片失败: " + (e && e.message));
      }
    } else {
      log("user 跳过(" + userSkip + ")");
    }

    if (!asstSkip) {
      try {
        await ms.saveFragment({
          content: "ASSISTANT: " + assistantMsg,
          sessionId,
          from: "assistant",
          timestamp: ts + 1,
          agent: "hermes",
        });
        log("✓ assistant 碎片已存 (" + assistantMsg.length + "字)");
      } catch (e) {
        log("assistant 碎片失败: " + (e && e.message));
      }
    } else {
      log("assistant 跳过(" + asstSkip + ")");
    }

    fs.writeFileSync(seenFile, new Date().toISOString());
  } finally {
    try {
      await ms.close();
    } catch {
      /* ignore */
    }
  }
}

main().catch((e) => {
  log("未捕获错误: " + (e && e.message) + " — 静默退出，不阻断 Hermes turn");
  process.exit(0);
});
