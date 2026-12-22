/**
 * Save Fragment Hook - 从 OpenClaw SQLite 读对话，碎片直接写入 Layer 4
 *
 * 2026-10-25 改造：OpenClaw v2026.10.7 起 session 存储从 sessions/*.jsonl 换成 SQLite
 * （~/.openclaw/agents/main/agent/openclaw-agent.sqlite 的 transcript_events 表）。
 * 本 hook 改为轮询该表，event_json 明文 / event_zstd 用 zlib.zstdDecompressSync 解压。
 * 解析出的消息格式与旧 jsonl 一致，过滤规则原样保留。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { DatabaseSync } = require("node:sqlite");
const { isHeartbeatOnly, isBackgroundNotice, isJunkBlob } = require("./filters.js");

let FragmentStore;
let EmbeddingService;
let createLanceDBClient;
let lancedbClient;

// ===== 配置 =====
const AGENT_DB = process.env.OPENCLAW_AGENT_DB || path.join(os.homedir(), ".openclaw", "agents", "main", "agent", "openclaw-agent.sqlite");
const POLL_INTERVAL_MS = 5000;
const PROCESSING_FILES = new Set();
const SAVED_IDS = new Set();
const SAVED_ID_QUEUE = [];
const MAX_SAVED_IDS = 50000;
const lastProcessedTimestamp = new Map();
const TIMESTAMP_FILE = path.join(__dirname, "last_processed_timestamp.json");
const MEMORY_SYSTEM_ROOT = process.env.MEMORY_SYSTEM_ROOT || path.join(os.homedir(), "Project", "memory-system");
// 发送者名称前缀（如 "张三: 内容"）要从内容里剥掉。
// 来源：环境变量 MEMORY_SPEAKER_NAMES（逗号分隔） + 同目录 local-settings.json 的 speakerNames（不入库）
function loadSpeakerNames() {
  const names = new Set();
  (process.env.MEMORY_SPEAKER_NAMES || "").split(",").map(s => s.trim()).filter(Boolean).forEach(n => names.add(n));
  try {
    const f = path.join(__dirname, "local-settings.json");
    if (fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, "utf8"));
      (Array.isArray(j.speakerNames) ? j.speakerNames : []).forEach(n => { if (typeof n === "string" && n.trim()) names.add(n.trim()); });
    }
  } catch {}
  return Array.from(names);
}
const SPEAKER_NAMES = loadSpeakerNames();
let embeddingServiceSingleton = null;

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
    // 原子写：先写临时文件再 rename，中途崩溃不会留下半个 JSON（否则下次全部从 0 重扫）
    const tmp = TIMESTAMP_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, TIMESTAMP_FILE);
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
  for (const name of SPEAKER_NAMES) {
    content = content.replace(new RegExp("^\\s*" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[:：]\\s*"), "").trim();
  }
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
      WHERE session_id = ? AND created_at >= ?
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

    let savedCount = 0;
    let maxTs = lastTs;
    let hadFailure = false;
    const seenContents = new Set();

    for (const msg of newMessages) {
      const content = msg.content;
      const ts = msg.timestampMs;
      if (ts > maxTs) maxTs = ts;

      // 同一批里连续重复的内容只存一次（重试、aborted run 会把同一段话再写一遍）
      const dedupeKey = msg.role + "|" + String(content || "").trim();
      if (seenContents.has(dedupeKey)) continue;
      seenContents.add(dedupeKey);

      if (isJunkBlob(content)) {
        process.stderr.write(`[SF] 过滤超长无断词内容: ${content.length}字符\n`);
        continue;
      }

      if (msg.role === "user") {
        if (/Read HEARTBEAT\.md if it exists/.test(content)) continue;
        if (/^\s*\[Queued messages while agent was busy\]/.test(content)) continue;
        if (isBackgroundNotice(content)) continue;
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
        if (savedId === null) hadFailure = true;
        else if (savedId) savedCount++;

      } else if (msg.role === "assistant") {
        if (!content || content.trim().length === 0) continue;
        if (content.trim() === "NO_REPLY") continue;
        // 只丢「整条就是心跳」的消息；正文里提到 HEARTBEAT_OK 的正常回答要保留
        if (isHeartbeatOnly(content)) continue;

        const savedId = await saveFragment(content, "assistant", sessionId, ts);
        if (savedId === null) hadFailure = true;
        else if (savedId) savedCount++;
      }
    }

    if (savedCount > 0) {
      process.stderr.write(`[SF] 增量 sk=${sessionId.slice(0, 8)} 新消息${newMessages.length}条 保存=${savedCount}\n`);
    }

    if (hadFailure) {
      // 游标不推进：下轮会重读这一段，已存成功的按 id 命中跳过，不会重复写。
      // 之前这里无条件推进，导致失败的消息永远采不到。
      process.stderr.write(`[SF] 有消息保存失败 sk=${sessionId.slice(0, 8)}，游标保持在 ${lastTs}，下轮重试\n`);
    } else {
      lastProcessedTimestamp.set(sessionId, maxTs);
      saveLastProcessedTimestamp();
    }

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
  // null = 本条没存成功，调用方不能推进游标
  if (!db) return null;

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
    // 不写零向量占位：零向量永远不能被向量检索召回，只会留下一行「看着成功、实际失明」的脏数据。
    // id 由内容决定，本轮不存，下轮轮询看到同一条会自然重试。
    process.stderr.write(`[SF] Embedding 最终失败，跳过本条（下轮轮询会重试）: ${embedError.message}\n`);
    return null;
  }

  const savedId = await fragmentStore.add({
    id, content: taggedContent, embedding,
    sessionId: sessionKey, from: role, agent: "openclaw", tags: [], timestamp
  });

  rememberSavedId(id);
  return savedId;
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

(async () => {
  await ensureDb();
  await backfillAllSessions();
  setInterval(pollOnce, POLL_INTERVAL_MS);
  process.stderr.write(`[SF] SQLite 轮询已启动（每 ${POLL_INTERVAL_MS / 1000} 秒）\n`);
})();
