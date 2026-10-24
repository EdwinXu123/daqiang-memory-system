/**
 * 强子(Hermes)历史对话 → 大强记忆系统 L4 全量回填
 *
 * 数据源: ~/.hermes/state.db 的 messages 表 (user/assistant), 按 session 分组
 * 目标:   raw_fragments (agent=hermes), 跟 hermes-post-llm-call 实时通路写的是同一张表
 *
 * 特性:
 *   - 分批 (BATCH=200 条消息一批, 一次 embedding 调用)
 *   - 断点续传 (checkpoint 文件记录已处理到的 message id, 崩了重跑自动跳过)
 *   - 去重 (dedupeKey = timestamp|role|content 哈希, 跟 handler.js / hermes-post-llm-call 同一套)
 *   - 过滤 (HEARTBEAT / NO_REPLY / 内部上下文 / 空内容 / 超长垃圾, 跟两个通路对齐)
 *   - 限速 (每批间隔, 不把 embedding API 打爆)
 *
 * 用法:
 *   node hermes-backfill.mjs            # 全量
 *   node hermes-backfill.mjs --dry      # 只统计, 不写库
 *   node hermes-backfill.mjs --reset    # 清 checkpoint 重跑
 */

import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const require = createRequire("/Users/edwin/Project/memory-system/");
const { getMemorySystem } = require("/Users/edwin/Project/memory-system/dist/index.js");

const HERMES_DB = "/Users/edwin/.hermes/state.db";
const CKPT_FILE = "/Users/edwin/.openclaw/workspace/hooks/save-fragment/hermes-backfill.checkpoint.json";
const BATCH = 200;            // 每批消息数
const BATCH_SLEEP_MS = 1500;  // 批间隔, 给 embedding API 喘口气
const MIN_LEN = 10;          // 过短消息丢弃

const DRY = process.argv.includes("--dry");
const RESET = process.argv.includes("--reset");

function log(m) { process.stderr.write("[BF] " + m + "\n"); }

function dedupeKey(ts, role, content) {
  return "ex_" + crypto.createHash("sha256").update(`${ts}|${role}|${content}`, "utf8").digest("hex");
}

/** 过滤规则: 跟 handler.js + hermes-post-llm-call 对齐, 只留真对话 */
function shouldSkip(content, role) {
  if (!content || content.trim().length < MIN_LEN) return true;
  if (/HEARTBEAT/i.test(content)) return true;
  if (content.includes("<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>")) return true;
  if (content.trim() === "NO_REPLY") return true;
  if (/^\[?HEARTBEAT(_OK)?\]?$/i.test(content.trim())) return true;
  if (/^\s*System \(untrusted\):/.test(content)) return true;
  if (role === "user" && /<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>/i.test(content)) return true;
  // 超长且无任何有效文字的 (binary 之类)
  if (content.length > 5000 && !/[\u4e00-\u9fff]/.test(content) && !/[a-zA-Z]{3,}/.test(content)) return true;
  return false;
}

function loadCheckpoint() {
  if (RESET) { try { fs.unlinkSync(CKPT_FILE); } catch { } }
  try {
    const c = JSON.parse(fs.readFileSync(CKPT_FILE, "utf8"));
    return c;
  } catch {
    return { lastMessageId: 0, sessions: {}, written: 0, skipped: 0 };
  }
}

function saveCheckpoint(ck) {
  fs.writeFileSync(CKPT_FILE, JSON.stringify(ck, null, 2));
}

/** 按 session 拉全部 user/assistant 消息 (按 id 升序, 保证时间序) */
function fetchAllMessages(afterId) {
  const sql =
    `SELECT m.id, m.session_id, m.role, m.content, m.timestamp
     FROM messages m
     WHERE m.role IN ('user','assistant')
       AND m.content IS NOT NULL
       AND length(m.content) >= ${MIN_LEN}
       AND m.id > ${afterId}
     ORDER BY m.id ASC
     LIMIT ${BATCH}`;
  const out = execFileSync("sqlite3", ["-json", HERMES_DB, sql], {
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  });
  if (!out.trim()) return [];
  return JSON.parse(out);
}

function escapeForWhere(v) {
  return v.replace(/[",]/g, (c) => (c === '"' ? '\\"' : c));
}

async function main() {
  const ck = loadCheckpoint();
  log(`起始断点 lastMessageId=${ck.lastMessageId} (累计已写 ${ck.written})`);

  // 先估算总量
  const total = execFileSync("sqlite3", [HERMES_DB,
    `SELECT COUNT(*) FROM messages WHERE role IN ('user','assistant') AND content IS NOT NULL AND length(content)>=${MIN_LEN};`],
    { encoding: "utf8" }).trim();
  log(`state.db 有效消息总量: ${total}`);

  let cursor = ck.lastMessageId;
  let batchNo = 0;

  let ms;
  if (!DRY) {
    ms = await getMemorySystem();
  }

  while (true) {
    const rows = fetchAllMessages(cursor);
    if (rows.length === 0) break;
    batchNo++;

    const keep = rows.filter((r) => !shouldSkip(String(r.content), r.role));
    cursor = rows[rows.length - 1].id;

    if (DRY) {
      log(`[dry] batch#${batchNo} rows=${rows.length} keep=${keep.length} (id ${rows[0].id}~${cursor})`);
      saveCheckpoint(ck);
      continue;
    }

    let wrote = 0;
    for (const r of keep) {
      const content = String(r.content).trim();
      const ts = Math.round(Number(r.timestamp) * 1000);
      const role = r.role; // user / assistant
      const id = dedupeKey(ts, role, content);
      const tagged = role === "user" ? `USER: ${content}` : `ASSISTANT: ${content}`;

      try {
        // 选项 A: 信任 dedupeKey (sha256, 确定性), 不查重直接写。
        // 重复跑时同一条内容哈希一样, LanceDB add 同 id 覆盖, 天然幂等。
        const fragmentStore = ms.fragments; // FragmentStore 实例, 跟 handler.js 同构
        const embeddingService = ms.embedding;
        let embedding;
        try {
          embedding = await embeddingService.embed(tagged);
        } catch {
          // embedding 失败降级为 0 向量, 内容仍入库, 等 Dream 再算
          embedding = new Array(1024).fill(0);
        }
        await fragmentStore.add({
          id,
          content: tagged,
          embedding,
          sessionId: r.session_id,
          from: role,
          agent: "hermes",
          tags: [],
          timestamp: ts,
        });
        wrote++;
        ck.written++;
      } catch (e) {
        ck.skipped++;
        log(`单条失败 id=${id.slice(0,16)}: ${e.message}`);
      }
    }

    ck.lastMessageId = cursor;
    saveCheckpoint(ck);
    log(`batch#${batchNo} rows=${rows.length} wrote=${wrote} skippedTotal=${ck.skipped} lastId=${cursor}`);

    if (rows.length < BATCH) break; // 最后一批了
    await new Promise((r) => setTimeout(r, BATCH_SLEEP_MS));
  }

  if (!DRY) {
    await ms.close();
    log(`完成. 本次写入=${ck.written}, 累计跳过=${ck.skipped}`);
  } else {
    log("dry-run 结束, 未写库");
  }
}

main().catch((e) => {
  log("未捕获错误: " + e.message);
  process.exit(1);
});
