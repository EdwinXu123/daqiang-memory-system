/**
 * Save Fragment Hook - 实时监听 sessions 目录，碎片直接写入 Layer 4
 *
 * 核心思路：
 * - 使用 fs.watchFile 轮询 sessions/*.jsonl 文件（fs.watch 在 macOS 下不可靠）
 * - 文件变化 → 立即读取 → 解析 user/assistant 消息 → 写入 LanceDB
 * - 防抖：同 session 1 秒内只处理一次
 * - 去重：写时查 LanceDB（持久层）+ SAVED_IDS（内存层）
 *
 * 注意：做梦触发完全由定时 cron 控制，hook 不负责触发逻辑
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

let FragmentStore;
let EmbeddingService;
let createLanceDBClient;
let lancedbClient;

// ===== 配置 =====
const WATCH_DIR = "/Users/edwin/.openclaw/agents/main/sessions";
const watchDebounceTimers = new Map();
const PROCESSING_FILES = new Set();
const WATCHED_FILES = new Set(); // 已订阅监听的文件，防止重复监听
const SAVED_IDS = new Set();
const SAVED_ID_QUEUE = [];
const MAX_SAVED_IDS = 50000;
const lastProcessedTimestamp = new Map();
const TIMESTAMP_FILE = path.join(__dirname, "last_processed_timestamp.json");
const MEMORY_SYSTEM_ROOT = "/Users/edwin/Project/memory-system";
const SESSION_END_TIMEOUT_MS = 60 * 60 * 1000; // 60 分钟无新消息 = session 结束
let embeddingServiceSingleton = null;
let lastWriteTimestamp = new Map(); // 记录每个文件的最后写入时间

// 加载上次保存的时间戳（持久化，重启后恢复）
function loadLastProcessedTimestamp() {
  try {
    if (fs.existsSync(TIMESTAMP_FILE)) {
      const data = JSON.parse(fs.readFileSync(TIMESTAMP_FILE, 'utf8'));
      Object.entries(data).forEach(([k, v]) => lastProcessedTimestamp.set(k, v));
      process.stderr.write(`[SF] 已从文件恢复 ${lastProcessedTimestamp.size} 个文件的时间戳\n`);
    }
  } catch (e) {
    process.stderr.write(`[SF] 加载时间戳失败: ${e.message}\n`);
  }
}

// 保存时间戳到文件
function saveLastProcessedTimestamp() {
  try {
    const obj = {};
    lastProcessedTimestamp.forEach((v, k) => obj[k] = v);
    fs.writeFileSync(TIMESTAMP_FILE, JSON.stringify(obj), 'utf8');
  } catch (e) {
    process.stderr.write(`[SF] 保存时间戳失败: ${e.message}\n`);
  }
}

// 启动时恢复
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

/**
 * 初始化文件轮询监听（fs.watchFile，1秒轮询间隔）
 * 使用 fs.watchFile 而不是 fs.watch，因为 macOS 下 FSEvents 不可靠
 * 每次调用都扫描目录，新 session 文件也会被监听
 */
function initFileWatcher() {
  let sessionFiles = [];
  try {
    sessionFiles = fs.readdirSync(WATCH_DIR).filter(f => f.endsWith('.jsonl'));
  } catch (e) {
    process.stderr.write(`[SF] 无法读取 sessions 目录: ${e.message}\n`);
    return;
  }

  for (const file of sessionFiles) {
    const filePath = path.join(WATCH_DIR, file);
    startWatching(filePath);
  }

  process.stderr.write(`[SF] fs.watchFile 已监听 ${sessionFiles.length} 个 session 文件\n`);
}

function startWatching(filePath) {
  if (WATCHED_FILES.has(filePath)) return; // 已监听则跳过
  WATCHED_FILES.add(filePath);

  // 使用 poll 模式，1秒间隔
  fs.watchFile(filePath, { interval: 1000, persistent: true }, (curr, prev) => {
    // 文件大小增加或有内容变化
    if (curr.size > prev.size) {
      // 更新最后写入时间
      lastWriteTimestamp.set(filePath, Date.now());

      if (watchDebounceTimers.has(filePath)) {
        clearTimeout(watchDebounceTimers.get(filePath));
      }
      watchDebounceTimers.set(filePath, setTimeout(() => {
        watchDebounceTimers.delete(filePath);
        processFile(filePath);
      }, 1000));
    }
  });
}

/**
 * 处理单个 transcript 文件（增量：只读上次之后的增量）
 */
async function processFile(filePath) {
  if (PROCESSING_FILES.has(filePath)) return;
  PROCESSING_FILES.add(filePath);

  const lastTs = lastProcessedTimestamp.get(filePath) || 0;

  try {
    const messages = parseTranscriptFromFile(filePath);
    if (messages.length === 0) {
      PROCESSING_FILES.delete(filePath);
      return;
    }

    const newMessages = messages.filter(m => m.timestampMs > lastTs);
    if (newMessages.length === 0) {
      PROCESSING_FILES.delete(filePath);
      return;
    }

    const sessionKey = path.basename(filePath, ".jsonl");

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

        const savedId = await saveFragment(content, "user", sessionKey, ts);
        if (savedId) savedCount++;

      } else if (msg.role === "assistant") {
        if (!content || content.trim().length === 0) continue;
        if (content.trim() === "NO_REPLY") continue;
        if (content.includes("HEARTBEAT_OK")) continue;

        if (content.length > 5000 && !/[\u4e00-\u9fff]/.test(content) && !/[a-zA-Z]{3,}/.test(content)) {
          process.stderr.write(`[SF] 过滤超长垃圾: ${content.length}字符\n`);
          continue;
        }

        const savedId = await saveFragment(content, "assistant", sessionKey, ts);
        if (savedId) savedCount++;
      }
    }

    process.stderr.write(`[SF] 增量 sk=${sessionKey} 新消息${newMessages.length}条 保存=${savedCount}\n`);

    // 更新最大时间戳并持久化
    lastProcessedTimestamp.set(filePath, maxTs);
    saveLastProcessedTimestamp();

    // 检测 session 是否结束（10 分钟无新消息）
    checkAndSummarizeSession(filePath, sessionKey, messages);
  } catch (error) {
    process.stderr.write(`[SF] processFile 失败: ${error.message}\n`);
  } finally {
    PROCESSING_FILES.delete(filePath);
  }
}

/**
 * 解析指定 transcript 文件，返回所有有效消息（按时间升序）
 */
function parseTranscriptFromFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    return [];
  }

  const lines = raw.split("\n").filter(l => l.trim());
  const messages = [];

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed.type !== "message" || !parsed.message) continue;
      const msgRole = parsed.message.role;
      if (typeof msgRole !== 'string' || (msgRole !== 'user' && msgRole !== 'assistant')) continue;

      let content = parsed.message.content;
      if (Array.isArray(content)) {
        let text = "";
        for (const item of content) {
          if (item.type === "text" && item.text) text += item.text + "\n";
        }
        content = text.trim();
      } else if (typeof content === "object" && content !== null) {
        content = content.text || "";
      }

      if (typeof content !== "string" || content.length < 1) continue;

      content = content
        .replace(/Conversation info \(untrusted metadata\):\s*```json[\s\S]*?```\s*/gi, "")
        .replace(/Sender \(untrusted metadata\):\s*```json[\s\S]*?```\s*/gi, "")
        .replace(/\[message_id:\s*om_[^\]]+\]\s*/gi, "")
        .replace(/^`?json\s*$/gim, "")
        .trim();

      content = content.replace(/^\s*徐涛:\s*/, "").trim();

      if (content.length < 1) continue;
      if (/^\s*System \(untrusted\):/.test(content)) continue;
      if (/^\s*\[Queued/.test(content)) continue;
      if (/^\s*\[message_id:/.test(content)) continue;
      if (/^\s*A new session was started/.test(content)) continue;
      if (
        /^\s*Read HEARTBEAT\.md if it exists\.?\s*$/i.test(content) ||
        /^\s*HEARTBEAT(?:_OK)?\s*$/i.test(content) ||
        /^\s*\[HEARTBEAT(?:_OK)?\]\s*$/i.test(content)
      ) {
        continue;
      }

      const parsedTimestampMs = parsed.message.timestamp
        ? new Date(parsed.message.timestamp).getTime()
        : NaN;
      const timestampMs = Number.isFinite(parsedTimestampMs) ? parsedTimestampMs : Date.now();
      if (!Number.isFinite(parsedTimestampMs) && parsed.message.timestamp) {
        process.stderr.write(`[SF] 非法时间戳，使用当前时间兜底: ${String(parsed.message.timestamp)}\n`);
      }
      messages.push({
        role: parsed.message.role,
        content,
        timestampMs
      });
    } catch {
      continue;
    }
  }

  return messages;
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

/**
 * 保存单条消息到 LanceDB
 */
async function saveFragment(content, role, sessionKey, timestamp) {
  const db = await ensureDb();
  if (!db) return;

  const dedupeKey = `${timestamp}|${role}|${content}`;
  const id = "ex_" + crypto.createHash("sha256").update(dedupeKey, "utf8").digest("hex");
  const taggedContent = role === "user"
    ? `USER: ${content}`
    : `ASSISTANT: ${content}`;

  if (SAVED_IDS.has(id)) {
    return;
  }

  try {
    const table = await db.getFragmentsTable();
    const existing = await table.query().where(`id = '${id}'`).limit(1).toArray();
    if (existing.length > 0) {
      rememberSavedId(id);
      return;
    }
  } catch (e) {
    // 查询失败，继续保存
  }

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
    id,
    content: taggedContent,
    embedding,
    sessionId: sessionKey,
    from: role,
    agent: "openclaw",
    tags: [],
    timestamp
  });

  rememberSavedId(id);
  return savedId;
}

/**
 * 检测 session 是否结束（10分钟无新消息），生成摘要
 */
async function checkAndSummarizeSession(filePath, sessionKey, allMessages) {
  try {
    const lastWrite = lastWriteTimestamp.get(filePath) || 0;
    const timeSinceLastWrite = Date.now() - lastWrite;

    // 如果距离上次写入不到 10 分钟，不触发
    if (timeSinceLastWrite < SESSION_END_TIMEOUT_MS) return;

    // 至少要有 3 条消息才算一个有意义的 session
    if (allMessages.length < 3) return;

    // 获取有效消息（排除系统消息）
    const validMessages = allMessages.filter(m => {
      if (!m.content || m.content.length < 5) return false;
      if (m.content.includes('HEARTBEAT')) return false;
      if (m.content.includes('System (untrusted)')) return false;
      return true;
    });

    if (validMessages.length < 3) return;

    // 检查是否已经生成过摘要（避免重复）
    const summaryMarker = validMessages.find(m =>
      m.content.includes('SESSION_SUMMARY_MARKER')
    );
    if (summaryMarker) return; // 已有摘要，跳过

    // 构建摘要用的消息列表
    const summaryMessages = validMessages.map(m => ({
      role: m.role,
      text: m.content,
      timestamp: m.timestampMs
    }));

    const startTime = validMessages[0].timestampMs;
    const endTime = validMessages[validMessages.length - 1].timestampMs;
    const durationSecs = Math.round((endTime - startTime) / 1000);

    // 调用记忆系统的 generateSessionSummary
    const memorySystem = require(path.join(MEMORY_SYSTEM_ROOT, "dist", "index.js"));
    const ms = await memorySystem.getMemorySystem();

    const result = await ms.generateSessionSummary(
      summaryMessages,
      sessionKey,
      durationSecs,
      startTime
    );

    // 不要在这里 ms.close()！
    // getMemorySystem() 返回的是全局单例，close() 会把 db.conn 置空，
    // 之后所有走单例的调用都会 failed: Not connected（曾导致 50 次摘要写入失败，
    // 每重启一次只能成功写 1 条）。hook 是常驻进程，连接就该一直开着。

    if (result) {
      process.stderr.write(`[SF] Session 摘要生成: sk=${sessionKey} 消息${validMessages.length}条 摘要="${result.summary.substring(0, 60)}..."\n`);

      // 在文件末尾追加摘要标记（避免重复生成）
      const marker = `\nSESSION_SUMMARY_MARKER\n{"summary":"${result.summary.replace(/"/g, '\\"')}","topics":[${result.topics.map(t => `"${t}"`).join(',')}],"isImportant":${result.isImportant}}\n`;
      fs.appendFileSync(filePath, marker, 'utf8');
    }
  } catch (error) {
    process.stderr.write(`[SF] Session 摘要生成失败: ${error.message}\n`);
  }
}

// ===== OpenClaw Hook 入口 =====

// 首次加载时初始化一次（启动时 session 文件可能还不存在）
initFileWatcher();

const handler = async (event) => {
  // 每次消息事件都重新扫描目录，发现新 session 文件立即监听
  initFileWatcher();
};

module.exports = handler;

// ===== 启动时批量回填未处理 session =====
async function backfillAllSessions() {
  let sessionFiles = [];
  try {
    sessionFiles = fs.readdirSync(WATCH_DIR).filter(f => f.endsWith('.jsonl') && !f.endsWith('.trajectory.jsonl'));
  } catch (e) {
    process.stderr.write(`[SF] 无法读取 sessions 目录: ${e.message}\n`);
    return;
  }

  let processed = 0;
  for (const file of sessionFiles) {
    const filePath = path.join(WATCH_DIR, file);
    if (lastProcessedTimestamp.has(filePath)) continue;
    await processFile(filePath);
    processed++;
  }
  process.stderr.write(`[SF] 启动回填: 扫描了 ${sessionFiles.length} 个 session，回填了 ${processed} 个\n`);
}

// ===== 周期性兜底扫描（每30分钟全量检查一次）=====
setInterval(async () => {
  let scanned = 0, processed = 0;
  try {
    const sessionFiles = fs.readdirSync(WATCH_DIR).filter(f => f.endsWith('.jsonl') && !f.endsWith('.trajectory.jsonl'));
    for (const file of sessionFiles) {
      const filePath = path.join(WATCH_DIR, file);
      scanned++;
      if (!lastProcessedTimestamp.has(filePath)) {
        await processFile(filePath);
        processed++;
      }
    }
    if (processed > 0) {
      process.stderr.write(`[SF] 周期扫描: ${scanned} 个 session，发现 ${processed} 个未处理\n`);
    }
  } catch (e) {
    process.stderr.write(`[SF] 周期扫描失败: ${e.message}\n`);
  }
}, 30 * 60 * 1000);

// ===== 启动流程 =====
(async () => {
  loadLastProcessedTimestamp();
  await ensureDb();
  initFileWatcher();
  await backfillAllSessions();
})();
