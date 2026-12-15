/**
 * Save Fragment Hook - 从 OpenClaw SQLite 读对话，碎片直接写入 Layer 4
 *
 * 2026-10-25 改造：OpenClaw v2026.10.7 起 session 存储从 sessions/*.jsonl 换成 SQLite
 * （~/.openclaw/agents/main/agent/openclaw-agent.sqlite 的 transcript_events 表）。
 * 本 hook 改为轮询该表，event_json 明文 / event_zstd 用 zlib.zstdDecompressSync 解压。
 * 解析出的消息格式与旧 jsonl 一致，过滤规则原样保留。
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { DatabaseSync } = require("node:sqlite");

let FragmentStore;
let EmbeddingService;
let createLanceDBClient;
let lancedbClient;

// ===== 配置 =====
const AGENT_DB = "/Users/edwin/.openclaw/agents/main/agent/openclaw-agent.sqlite";
const POLL_INTERVAL_MS = 5000;
const PROCESSING_FILES = new Set();
const SAVED_IDS = new Set();
const SAVED_ID_QUEUE = [];
const MAX_SAVED_IDS = 50000;
const lastProcessedTimestamp = new Map();
const TIMESTAMP_FILE = path.join(__dirname, "last_processed_timestamp.json");
const SUMMARY_MARK_FILE = path.join(__dirname, "summarized_sessions.json");
let summaryUnsupportedWarned = false;
const MEMORY_SYSTEM_ROOT = "/Users/edwin/Project/memory-system";
const SESSION_END_TIMEOUT_MS = 60 * 60 * 1000;
let embeddingServiceSingleton = null;
const lastWriteTimestamp = new Map();

function loadLastProcessedTimestamp() {
  try {
    if (fs.existsSync(TIMESTAMP_FILE)) {
      const data = JSON.parse(fs.readFileSync(TIMESTAMP_FILE, 'utf8'));
      let migrated = 0;
      Object.entries(data).forEach(([k, v]) => {
        let key = k;
        if (k.includes("/sessions/") || k.endsWith(".jsonl")) {
          key = path.basename(k, ".jsonl");
          migrated++;
        }
        lastProcessedTimestamp.set(key, v);
      });
      process.stderr.write(`[SF] 已恢复 ${lastProcessedTimestamp.size} 个 session 时间戳（迁移 ${migrated} 个旧 key）\n`);
      if (migrated > 0) saveLastProcessedTimestamp();
    }
  } catch (e) {
    process.stderr.write(`[SF] 加载时间戳失败: ${e.message}\n`);
  }
}

function saveLastProcessedTimestamp() {
  try {
    const obj = {};
    lastProcessedTimestamp.forEach((v, k) => obj[k] = v);
    fs.writeFileSync(TIMESTAMP_FILE, JSON.stringify(obj), 'utf8');
  } catch (e) {
    process.stderr.write(`[SF] 保存时间戳失败: ${e.message}\n`);
  }
}

loadLastProcessedTimestamp();

function rememberSavedId(id) {
  if (SAVED_IDS.has(id)) return;
  SAVED_IDS.add(id);
  SAVED_ID_QUEUE.push(id);
  if (SAVED_ID_QUEUE.length > MAX_SAVED_IDS) {
    const oldest = SAVED_ID_QUEUE.shift();
    if (oldest) SAVED_IDS.delete(oldest);
  }
}

function getEmbeddingService() {
  if (!embeddingServiceSingleton) {
    embeddingServiceSingleton = new EmbeddingService();
  }
  return embeddingServiceSingleton;
}

// ===== SQLite 数据源 =====

function openAgentDb() {
  return new DatabaseSync(AGENT_DB, { readOnly: true });
}

function listSessions(db) {
  try {
    return db.prepare(`
      SELECT session_id, MAX(created_at) AS last_ts, COUNT(*) AS n
      FROM transcript_events
      GROUP BY session_id
    `).all();
  } catch (e) {
    process.stderr.write(`[SF] 查询 session 列表失败: ${e.message}\n`);
    return [];
  }
}

function cleanContent(content) {
  content = content
    .replace(/Conversation info \(untrusted metadata\):\s*```json[\s\S]*?```\s*/gi, "")
    .replace(/Sender \(untrusted metadata\):\s*```json[\s\S]*?```\s*/gi, "")
    .replace(/\[message_id:\s*om_[^\]]+\]\s*/gi, "")
    .replace(/^`?json\s*$/gim, "")
    .trim();
  content = content.replace(/^\s*徐涛:\s*/, "").trim();
  return content;
}

function isNoise(content) {
  if (content.length < 1) return true;
  if (/^\s*System \(untrusted\):/.test(content)) return true;
  if (/^\s*\[Queued/.test(content)) return true;
  if (/^\s*\[message_id:/.test(content)) return true;
  if (/^\s*A new session was started/.test(content)) return true;
  if (/^\s*Read HEARTBEAT\.md if it exists\.?\s*$/i.test(content)) return true;
  if (/^\s*HEARTBEAT(?:_OK)?\s*$/i.test(content)) return true;
  if (/^\s*\[HEARTBEAT(?:_OK)?\]\s*$/i.test(content)) return true;
  return false;
}

function parseTranscriptFromDb(db, sessionId, sinceMs) {
  let rows;
  try {
    rows = db.prepare(`
      SELECT seq, created_at, event_json, event_zstd
      FROM transcript_events
      WHERE session_id = ? AND created_at > ?
      ORDER BY seq ASC
    `).all(sessionId, sinceMs || 0);
  } catch (e) {
    process.stderr.write(`[SF] 查询 ${sessionId} 失败: ${e.message}\n`);
    return [];
  }

  const messages = [];
  for (const row of rows) {
    let text = null;
    if (row.event_json) {
      text = row.event_json;
    } else if (row.event_zstd) {
      try {
        text = zlib.zstdDecompressSync(Buffer.from(row.event_zstd)).toString("utf8");
      } catch (e) {
        process.stderr.write(`[SF] zstd 解压失败 seq=${row.seq}: ${e.message}\n`);
        continue;
      }
    }
    if (!text) continue;

    let parsed;
    try { parsed = JSON.parse(text); } catch { continue; }
    if (parsed.type !== "message" || !parsed.message) continue;

    const role = parsed.message.role;
    if (typeof role !== "string" || (role !== "user" && role !== "assistant")) continue;

    let content = parsed.message.content;
    if (Array.isArray(content)) {
      let t = "";
      for (const item of content) {
        if (item.type === "text" && item.text) t += item.text + "\n";
      }
      content = t.trim();
    } else if (typeof content === "object" && content !== null) {
      content = content.text || "";
    }
    if (typeof content !== "string" || content.length < 1) continue;

    content = cleanContent(content);
    if (isNoise(content)) continue;

    const tsRaw = parsed.timestamp || (parsed.message && parsed.message.timestamp);
    const parsedTs = tsRaw ? new Date(tsRaw).getTime() : NaN;
    const timestampMs = Number.isFinite(parsedTs) ? parsedTs : Number(row.created_at);

    messages.push({ role, content, timestampMs });
  }

  return messages;
}

async function processSession(db, sessionId) {
  if (PROCESSING_FILES.has(sessionId)) return;
  PROCESSING_FILES.add(sessionId);

  const lastTs = lastProcessedTimestamp.get(sessionId) || 0;

  try {
    const newMessages = parseTranscriptFromDb(db, sessionId, lastTs);
    if (newMessages.length === 0) return;

    // 先记住上一轮活动时间：会话摘要要判断「距上次消息 ≥1 小时」，
    // 如果先写 lastWriteTimestamp 再判断，永远是刚写过 → 摘要永远不会触发。
    const prevLastWrite = lastWriteTimestamp.get(sessionId) || 0;
    lastWriteTimestamp.set(sessionId, Date.now());

    let savedCount = 0;
    let maxTs = lastTs;

    for (const msg of newMessages) {
      const content = msg.content;
      const ts = msg.timestampMs;
      if (ts > maxTs) maxTs = ts;

      if (msg.role === "user") {
        if (/Read HEARTBEAT\.md if it exists/.test(content)) continue;
        if (/^\s*\[Queued messages while agent was busy\]/.test(content)) continue;
        if (/<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>/.test(content)) continue;
        if (/^\s*System \(untrusted\):/.test(content)) continue;
        if (/^Note: The previous agent run was aborted/.test(content)) continue;
        if (/^Pre-compaction memory flush/.test(content)) continue;
        if (/^USER:\s*\[(Queued|System |HEARTBEAT)/.test(content)) continue;
        if (/^USER:\s*\[message_id:/.test(content)) continue;
        if (/^\s*json\s*\{[\s\S]*"message_id"[\s\S]*\}\s*$/i.test(content)) continue;
        if (/^\s*\{[\s\S]*"message_id"[\s\S]*\}\s*$/i.test(content)) continue;
        if (content.length < 1) continue;

        const savedId = await saveFragment(content, "user", sessionId, ts);
        if (savedId) savedCount++;

      } else if (msg.role === "assistant") {
        if (!content || content.trim().length === 0) continue;
        if (content.trim() === "NO_REPLY") continue;
        if (content.includes("HEARTBEAT_OK")) continue;

        if (content.length > 5000 && !/[\u4e00-\u9fff]/.test(content) && !/[a-zA-Z]{3,}/.test(content)) {
          process.stderr.write(`[SF] 过滤超长垃圾: ${content.length}字符\n`);
          continue;
        }

        const savedId = await saveFragment(content, "assistant", sessionId, ts);
        if (savedId) savedCount++;
      }
    }

    if (savedCount > 0) {
      process.stderr.write(`[SF] 增量 sk=${sessionId.slice(0, 8)} 新消息${newMessages.length}条 保存=${savedCount}\n`);
    }

    lastProcessedTimestamp.set(sessionId, maxTs);
    saveLastProcessedTimestamp();

    await checkAndSummarizeSession(sessionId, newMessages, prevLastWrite);
  } catch (error) {
    process.stderr.write(`[SF] processSession 失败 ${sessionId.slice(0, 8)}: ${error.message}\n`);
  } finally {
    PROCESSING_FILES.delete(sessionId);
  }
}

// ===== 辅助函数 =====

async function ensureDb() {
  if (lancedbClient) return lancedbClient;
  try {
    const memorySystem = require(path.join(MEMORY_SYSTEM_ROOT, "dist", "index.js"));
    FragmentStore = memorySystem.FragmentStore;
    EmbeddingService = memorySystem.EmbeddingService;
    createLanceDBClient = memorySystem.createLanceDBClient;
    const dbPath = path.join(MEMORY_SYSTEM_ROOT, "data", "raw_fragments_db.lance");
    lancedbClient = await createLanceDBClient(dbPath);
    return lancedbClient;
  } catch (error) {
    process.stderr.write(`[SF] Failed to load memory-system: ${error.message}\n`);
    return null;
  }
}

async function saveFragment(content, role, sessionKey, timestamp) {
  const db = await ensureDb();
  if (!db) return;

  const dedupeKey = `${timestamp}|${role}|${content}`;
  const id = "ex_" + crypto.createHash("sha256").update(dedupeKey, "utf8").digest("hex");
  const taggedContent = role === "user" ? `USER: ${content}` : `ASSISTANT: ${content}`;

  if (SAVED_IDS.has(id)) return;

  try {
    const table = await db.getFragmentsTable();
    const existing = await table.query().where(`id = '${id}'`).limit(1).toArray();
    if (existing.length > 0) {
      rememberSavedId(id);
      return;
    }
  } catch (e) { /* 查询失败，继续保存 */ }

  const fragmentStore = new FragmentStore(db);
  const embeddingService = getEmbeddingService();

  let embedding;
  let embedError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      embedding = await embeddingService.embed(taggedContent);
      embedError = null;
      break;
    } catch (e) {
      embedError = e;
      if (attempt < 3) {
        const waitMs = Math.pow(2, attempt) * 1000;
        process.stderr.write(`[SF] Embedding 失败，${waitMs / 1000}秒后重试...\n`);
        await new Promise(r => setTimeout(r, waitMs));
      }
    }
  }
  if (embedError) {
    process.stderr.write(`[SF] Embedding 最终失败: ${embedError.message}\n`);
    embedding = new Array(1024).fill(0);
  }

  const savedId = await fragmentStore.add({
    id, content: taggedContent, embedding,
    sessionId: sessionKey, from: role, agent: "openclaw", tags: [], timestamp
  });

  rememberSavedId(id);
  return savedId;
}

// ===== 会话摘要 =====

function loadSummarizedSessions() {
  try {
    if (fs.existsSync(SUMMARY_MARK_FILE)) {
      return JSON.parse(fs.readFileSync(SUMMARY_MARK_FILE, "utf8")) || {};
    }
  } catch (e) { /* ignore */ }
  return {};
}

function markSummarized(sessionId) {
  try {
    const d = loadSummarizedSessions();
    d[sessionId] = Date.now();
    fs.writeFileSync(SUMMARY_MARK_FILE, JSON.stringify(d), "utf8");
  } catch (e) {
    process.stderr.write(`[SF] 写摘要标记失败: ${e.message}\n`);
  }
}

async function checkAndSummarizeSession(sessionId, allMessages, prevLastWrite = 0) {
  try {
    // 会话结束判定：距离上一条消息 ≥1 小时（用上一轮的活动时间，不是本轮刚写的时间）
    if (Date.now() - prevLastWrite < SESSION_END_TIMEOUT_MS) return;
    if (allMessages.length < 3) return;

    const done = loadSummarizedSessions();
    if (done[sessionId]) return;

    const validMessages = allMessages.filter(m => {
      if (!m.content || m.content.length < 5) return false;
      if (m.content.includes('HEARTBEAT')) return false;
      if (m.content.includes('System (untrusted)')) return false;
      return true;
    });
    if (validMessages.length < 3) return;

    const summaryMessages = validMessages.map(m => ({
      role: m.role, text: m.content, timestamp: m.timestampMs
    }));

    const startTime = validMessages[0].timestampMs;
    const endTime = validMessages[validMessages.length - 1].timestampMs;
    const durationSecs = Math.round((endTime - startTime) / 1000);

    const memorySystem = require(path.join(MEMORY_SYSTEM_ROOT, "dist", "index.js"));
    const ms = await memorySystem.getMemorySystem();

    // MemorySystem 目前没有 generateSessionSummary（src/ 里 0 命中），直接调用会 TypeError。
    // 这里先探测再调，避免每轮都抛异常被吞掉；要启用会话摘要需先在 MemorySystem 里实现该方法。
    if (typeof ms.generateSessionSummary !== "function") {
      if (!summaryUnsupportedWarned) {
        summaryUnsupportedWarned = true;
        process.stderr.write("[SF] MemorySystem 未实现 generateSessionSummary，跳过会话摘要（只提示一次）\n");
      }
      return;
    }

    // 不 close ms：getMemorySystem() 是全局单例，close() 会把连接置空，
    // 之后 hook 里所有走单例的写入都会 Not connected（见提交 f6a6b0a 的教训）。
    const result = await ms.generateSessionSummary(summaryMessages, sessionId, durationSecs, startTime);
    if (result) {
      markSummarized(sessionId);
      process.stderr.write(`[SF] Session 摘要生成: sk=${sessionId.slice(0, 8)} 消息${validMessages.length}条\n`);
    }
  } catch (error) {
    process.stderr.write(`[SF] Session 摘要生成失败: ${error.message}\n`);
  }
}

// ===== 轮询主循环 =====

let pollRunning = false;

async function pollOnce() {
  if (pollRunning) return;
  pollRunning = true;
  let db;
  try {
    db = openAgentDb();
    const sessions = listSessions(db);
    for (const s of sessions) {
      const last = lastProcessedTimestamp.get(s.session_id) || 0;
      if (Number(s.last_ts) > last) {
        await processSession(db, s.session_id);
      }
    }
  } catch (e) {
    process.stderr.write(`[SF] 轮询失败: ${e.message}\n`);
  } finally {
    if (db) { try { db.close(); } catch (e) {} }
    pollRunning = false;
  }
}

const handler = async (event) => {
  await pollOnce();
};

module.exports = handler;

async function backfillAllSessions() {
  let db;
  let processed = 0;
  try {
    db = openAgentDb();
    const sessions = listSessions(db);
    for (const s of sessions) {
      const last = lastProcessedTimestamp.get(s.session_id) || 0;
      if (Number(s.last_ts) > last) {
        await processSession(db, s.session_id);
        processed++;
      }
    }
    process.stderr.write(`[SF] 启动回填: 扫描 ${sessions.length} 个 session，回填 ${processed} 个\n`);
  } catch (e) {
    process.stderr.write(`[SF] 启动回填失败: ${e.message}\n`);
  } finally {
    if (db) { try { db.close(); } catch (e) {} }
  }
}

setInterval(async () => { await pollOnce(); }, 30 * 60 * 1000);

(async () => {
  await ensureDb();
  await backfillAllSessions();
  setInterval(pollOnce, POLL_INTERVAL_MS);
  process.stderr.write(`[SF] SQLite 轮询已启动（每 ${POLL_INTERVAL_MS / 1000} 秒）\n`);
})();
