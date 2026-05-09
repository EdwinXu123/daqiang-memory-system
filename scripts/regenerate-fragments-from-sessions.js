/**
 * 从会话文件重建 L4 raw_fragments 数据
 *
 * 读取 ~/.hermes/sessions/ 下的 .jsonl 和 .json 会话文件，
 * 提取每条有内容的消息，生成 embedding，写入 LanceDB raw_fragments 表。
 *
 * 用法: node scripts/regenerate-fragments-from-sessions.js
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

const SESSIONS_DIR = path.join(process.env.HOME || "/Users/edwin", ".hermes", "sessions");
const MLX_BASE_URL = "http://localhost:8000/v1";
const MLX_MODEL   = "Qwen3.5-4B-MLX-4bit";
const EMBEDDING_DIM = 1024;

// ---------------------------------------------------------------------------
// LanceDB 依赖（运行时从 node_modules 加载）
// ---------------------------------------------------------------------------

const {
  connect,
  makeArrowTable,
} = require("@lancedb/lancedb");
const {
  Schema,
  Field,
  FixedSizeList,
  Float32,
  Utf8,
  Int64,
  List,
  Bool,
} = require("apache-arrow");

// ---------------------------------------------------------------------------
// 向量化：通过 MLX server embedding API 生成向量
// ---------------------------------------------------------------------------

const embedCache = new Map();

async function embedText(text) {
  const key = text.normalize("NFC").trim();
  if (embedCache.has(key)) {
    return embedCache.get(key);
  }

  const response = await fetch(`${MLX_BASE_URL}/embeddings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer dummy" },
    body: JSON.stringify({ model: MLX_MODEL, input: key }),
    signal: AbortSignal.timeout(60_000),
  });

  if (!response.ok) {
    throw new Error(`MLX embedding API error: ${response.status} ${response.statusText}`);
  }

  const embedData = await response.json();
  const vector = embedData?.data?.[0]?.embedding;

  if (!vector || !Array.isArray(vector)) {
    throw new Error("Embedding API returned unexpected format");
  }

  if (embedCache.size > 10000) {
    const keys = Array.from(embedCache.keys()).slice(0, 5000);
    keys.forEach((k) => embedCache.delete(k));
  }
  embedCache.set(key, vector);
  return vector;
}

// ---------------------------------------------------------------------------
// 解析会话文件
// ---------------------------------------------------------------------------

/**
 * 从 .jsonl 文件（OpenClaw 格式）提取消息碎片
 * 格式：每行一个 JSON，字段 role / content / timestamp
 */
function extractFromJsonl(filePath) {
  const sessionId = path.basename(filePath, ".jsonl");
  const rawLines = fs.readFileSync(filePath, "utf-8").split("\n");
  const msgs = [];

  let sessionStartMs = Date.now();

  for (const raw of rawLines) {
    if (!raw.trim()) continue;

    let rec;
    try {
      rec = JSON.parse(raw);
    } catch {
      continue;
    }

    if (rec.role === "session_meta") {
      // session_meta 包含 session_start 时间基准
      if (rec.timestamp) {
        const t = Date.parse(rec.timestamp);
        if (!isNaN(t)) sessionStartMs = t;
      }
      continue;
    }

    if (!rec.content || typeof rec.content !== "string" || rec.content.trim() === "") {
      continue;
    }

    const content = rec.content.trim();
    let timestampMs;

    if (rec.timestamp) {
      const t = Date.parse(rec.timestamp);
      timestampMs = isNaN(t) ? Date.now() : t;
    } else {
      timestampMs = Date.now();
    }

    msgs.push({
      sessionId,
      from: rec.role,   // user | assistant | tool
      content,
      timestamp: timestampMs,
    });
  }

  return msgs;
}

/**
 * 从 session_*.json 文件（OpenClaw 标准格式）提取消息碎片
 * 格式：{ session_id, session_start, messages: [{ role, content, timestamp? }] }
 */
function extractFromSessionJson(filePath) {
  const basename = path.basename(filePath);
  const sessionId = basename.replace(/^session_/, "").replace(/\.json$/, "");

  let data;
  try {
    data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch {
    return [];
  }

  const sessionStartMs = data.session_start
    ? Date.parse(data.session_start)
    : Date.now();

  const messages = Array.isArray(data.messages) ? data.messages : [];
  const msgs = [];

  for (const msg of messages) {
    if (!msg.content || typeof msg.content !== "string" || msg.content.trim() === "") {
      continue;
    }

    const content = msg.content.trim();
    let timestampMs;

    if (msg.timestamp) {
      const t = Date.parse(msg.timestamp);
      timestampMs = isNaN(t) ? Date.now() : t;
    } else {
      // 使用 session_start 作为基准时间（session JSON 消息本身不带时间戳）
      timestampMs = sessionStartMs;
    }

    msgs.push({
      sessionId,
      from: msg.role || "unknown",
      content,
      timestamp: timestampMs,
    });
  }

  return msgs;
}

/**
 * 遍历 sessions 目录，收集所有消息碎片
 * - .jsonl 文件：OpenClaw JSONL 格式（regenerate 用）
 * - session_*.json：OpenClaw 标准会话格式（主要数据源）
 * - 跳过 request_dump_*.json、sessions.json 等非会话文件
 */
function collectFragments(sessionsDir) {
  const entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  const all = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(sessionsDir, entry.name);

    if (entry.name.endsWith(".jsonl")) {
      all.push(...extractFromJsonl(full));
    } else if (entry.name.startsWith("session_") && entry.name.endsWith(".json")) {
      all.push(...extractFromSessionJson(full));
    }
  }

  return all;
}

// ---------------------------------------------------------------------------
// LanceDB 操作
// ---------------------------------------------------------------------------

function buildFragmentsSchema() {
  return new Schema([
    new Field("id",         new Utf8(),  false),
    new Field("content",    new Utf8(),  false),
    new Field("embedding",  new FixedSizeList(EMBEDDING_DIM, new Field("item", new Float32(), false)), false),
    new Field("sessionId",  new Utf8(),  false),
    new Field("from",       new Utf8(),  false),
    new Field("timestamp",  new Int64(), false),
    new Field("tags",       new List(new Field("item", new Utf8(), true)), false),
    new Field("is_dreamed", new Bool(),  false),
    new Field("is_failed",  new Bool(),  false),
  ]);
}

async function getOrCreateFragmentsTable(db, schema) {
  const tableName = "raw_fragments";

  try {
    return await db.openTable(tableName);
  } catch {
    // 表不存在，创建之
    const dummy = [
      {
        id: "00000000-0000-0000-0000-000000000000",
        content: " ",
        embedding: Array(EMBEDDING_DIM).fill(0),
        sessionId: " ",
        from: " ",
        timestamp: BigInt(0),
        tags: ["x"],
        is_dreamed: false,
        is_failed: false,
      },
    ];
    const arrowTable = makeArrowTable(dummy, { schema });
    const table = await db.createTable(tableName, arrowTable);
    await table.delete("id = '00000000-0000-0000-0000-000000000000'");
    console.log(`[LanceDB] Created table: ${tableName}`);
    return table;
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  console.log(`[Regenerate] 会话目录: ${SESSIONS_DIR}`);

  // 1. 收集碎片
  const fragments = collectFragments(SESSIONS_DIR);
  console.log(`[Regenerate] 共发现 ${fragments.length} 条消息碎片`);

  if (fragments.length === 0) {
    console.log("[Regenerate] 没有找到任何消息，退出。");
    return;
  }

  // 2. 确定 LanceDB 路径
  const memorySystemRoot = path.join(__dirname, "..");
  let dbPath;

  try {
    // 尝试从 dist 读取配置
    const distIndex = path.join(memorySystemRoot, "dist", "index");
    const mod = require(distIndex);
    dbPath = mod.DEFAULT_CONFIG?.storage?.dataDir;
  } catch {
    // 忽略，fallback 到默认路径
  }

  if (!dbPath) {
    dbPath = path.join(memorySystemRoot, "data", "raw_fragments.lance");
  }

  console.log(`[LanceDB] 数据库路径: ${dbPath}`);

  // 3. 连接 LanceDB
  const db = await connect(dbPath);
  const schema = buildFragmentsSchema();
  const table = await getOrCreateFragmentsTable(db, schema);

  // 4. 逐批生成 embedding 并写入
  let written = 0;
  const BATCH = 20;

  for (let i = 0; i < fragments.length; i += BATCH) {
    const batch = fragments.slice(i, i + BATCH);
    const records = [];

    for (const frag of batch) {
      let embedding;
      try {
        embedding = await embedText(frag.content);
      } catch (err) {
        console.warn(
          `[Regenerate] embedding 失败 "${frag.content.slice(0, 40)}...": ${err.message}`
        );
        embedding = Array(EMBEDDING_DIM).fill(0);
      }

      records.push({
        id: crypto.randomUUID(),
        content: frag.content,
        embedding,
        sessionId: frag.sessionId,
        from: frag.from,
        timestamp: BigInt(frag.timestamp),
        tags: [],
        is_dreamed: false,
        is_failed: false,
      });
    }

    if (records.length > 0) {
      await table.add(records);
      written += records.length;
    }

    const progress = Math.min(i + BATCH, fragments.length);
    process.stdout.write(`\r[Regenerate] 进度: ${progress}/${fragments.length} 条碎片已写入 ...`);
  }

  console.log(`\n[Regenerate] 完成，写了 ${written} 条碎片到 L4`);
  await db.close();
  process.exit(0);
}

main().catch((err) => {
  console.error("[Regenerate] 错误:", err.message);
  process.exit(1);
});
