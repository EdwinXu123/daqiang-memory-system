/**
 * raw_fragments 去重重建 v2 — 显式 Arrow schema (v1 因 embedding 类型推断失败而中止)
 *
 * 先用 2 行探针表验证建表路径, 通过后再动真表。
 */

const ldb = require("@lancedb/lancedb");
const {
  Schema, Field, Utf8, Int64, Bool, List, FixedSizeList, Float32, tableFromArrays,
} = require("apache-arrow");

const path = require("path");
const DB = path.join(__dirname, "..", "data", "raw_fragments_db.lance");
const FIELDS = [
  new Field("id", new Utf8(), false),
  new Field("content", new Utf8(), false),
  new Field("embedding", new FixedSizeList(1024, new Field("item", new Float32(), false)), false),
  new Field("sessionId", new Utf8(), false),
  new Field("from", new Utf8(), false),
  new Field("timestamp", new Int64(), false),
  new Field("tags", new List(new Field("item", new Utf8(), true)), false),
  new Field("is_dreamed", new Bool(), false),
  new Field("is_failed", new Bool(), false),
  new Field("agent", new Utf8(), false),
  new Field("is_expired", new Bool(), false),
];
const SCHEMA = new Schema(FIELDS);

/** 把普通对象数组转成符合 schema 的 Arrow table */
function toArrow(rows) {
  return ldb.makeArrowTable(rows.map((r) => ({
    id: String(r.id),
    content: String(r.content),
    embedding: Float32Array.from(r.embedding ?? new Array(1024).fill(0)),
    sessionId: String(r.sessionId ?? "unknown"),
    from: String(r.from ?? "user"),
    timestamp: BigInt(r.timestamp ?? 0),
    tags: Array.isArray(r.tags) ? r.tags.map(String) : [],
    is_dreamed: Boolean(r.is_dreamed),
    is_failed: Boolean(r.is_failed),
    agent: String(r.agent ?? "unknown"),
    is_expired: Boolean(r.is_expired),
  })), { schema: SCHEMA });
}

(async () => {
  const c = await ldb.connect(DB);

  // ---- 步骤 1: 探针表验证 ----
  console.log("=== 探针验证 ===");
  try { await c.dropTable("zz_probe"); } catch { }
  const probeRows = [{
    id: "p1", content: "probe", embedding: new Array(1024).fill(0.1),
    sessionId: "s1", from: "user", timestamp: 1n, tags: [], is_dreamed: false,
    is_failed: false, agent: "test", is_expired: false,
  }];
  const pt = await c.createTable("zz_probe", toArrow(probeRows));
  console.log("探针建表成功, 行数:", await pt.countRows());
  await c.dropTable("zz_probe");
  console.log("探针已清理");
  console.log("=== 探针通过, 开始正式去重 ===\n");

  // ---- 步骤 2: 读全表 ----
  const t = await c.openTable("raw_fragments");
  const before = await t.countRows();
  const rows = await t.query().limit(100000).toArray();
  console.log("重建前:", before, "行 | 读出:", rows.length);

  // ---- 步骤 3: 按 id 去重, 优先保留已做梦的 ----
  const map = new Map();
  for (const r of rows) {
    const cur = map.get(r.id);
    if (!cur) { map.set(r.id, r); continue; }
    if (!cur.is_dreamed && r.is_dreamed) map.set(r.id, r);
  }
  const deduped = [...map.values()];
  console.log("去重后:", deduped.length, "| 移除:", rows.length - deduped.length);
  if (deduped.length >= rows.length) { console.log("无重复, 跳过"); return; }

  // ---- 步骤 4: 重建 ----
  await c.dropTable("raw_fragments");
  console.log("旧表已删");
  const nt = await c.createTable("raw_fragments", toArrow(deduped));
  console.log("新表行数:", await nt.countRows());

  // ---- 步骤 5: FTS 索引 ----
  try {
    await nt.createIndex("content", { config: ldb.Index.fts() });
    console.log("FTS 索引已建");
  } catch (e) { console.log("FTS 索引建失败(不影响读写):", e.message); }

  // ---- 步骤 6: 校验 ----
  const check = await nt.query().limit(100000).toArray();
  const byAgent = {};
  check.forEach(r => { const a = r.agent || "(空)"; byAgent[a] = (byAgent[a] || 0) + 1; });
  console.log("agent 分布:", JSON.stringify(byAgent));
  const ids = new Set(check.map(r => r.id));
  console.log("唯一 id:", ids.size, "| 是否有重复:", ids.size === check.length ? "无" : "仍有");
})().catch(e => { console.error("ERR", e.message); process.exit(1); });
