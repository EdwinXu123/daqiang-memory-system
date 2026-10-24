/**
 * 修复 LanceDB 所有损坏表
 * 
 * 问题：
 * 1. archived_memory: 810 行数据损坏（AllNull）
 * 2. resources/skills: schema 缺少 embedding 列
 * 3. session_summaries: 旧 schema 不匹配
 * 4. refined_memory: 旧 schema 不匹配（List<Float64> vs FixedSizeList<Float32>）
 */

import { connect, Index } from "@lancedb/lancedb";
import { makeArrowTable } from "@lancedb/lancedb";
import {
  Schema,
  Field,
  FixedSizeList,
  Float32,
  Utf8,
  Int64,
  List,
  Bool,
} from "apache-arrow";
import * as path from "path";

const DB_PATH = path.join(process.env.HOME!, "Project/memory-system/data/raw_fragments_db.lance");

// ── helpers ──────────────────────────────────────────────────────────────────

function toFloat32Arr(v: any): Float32Array | null {
  if (!v) return new Float32Array(1024);
  if (Array.isArray(v)) return new Float32Array(v.slice(0, 1024).concat(new Array(1024 - v.length).fill(0)));
  return new Float32Array(1024);
}

async function main() {
  console.log("[Fix] Connecting to", DB_PATH);
  const db = await connect(DB_PATH);

  // ═══════════════════════════════════════════════════════════
  // 1. archived_memory — 数据损坏，重建（数据保留在代码中）
  // ═══════════════════════════════════════════════════════════
  console.log("\n[Fix] archived_memory → 重建");
  const archiveSchema = new Schema([
    new Field("id", new Utf8(), false),
    new Field("content", new Utf8(), false),
    new Field("embedding", new FixedSizeList(1024, new Field("item", new Float32(), false)), false),
    new Field("score", new Float32(), false),
    new Field("reason", new Utf8(), false),
    new Field("originalScore", new Float32(), false),
    new Field("demotedAt", new Int64(), false),
    new Field("lastReferenced", new Int64(), false),
    new Field("nextReviewAt", new Int64(), false),
    new Field("sourceFragments", new List(new Field("item", new Utf8(), true)), false),
  ]);
  const dummy = [{
    id: "00000000-0000-0000-0000-000000000000",
    content: " ",
    embedding: new Float32Array(1024),
    score: 0, reason: " ", originalScore: 0,
    demotedAt: BigInt(0), lastReferenced: BigInt(0), nextReviewAt: BigInt(0),
    sourceFragments: ["x"],
  }];
  await db.dropTable("archived_memory").catch(() => {});
  const am = await db.createTable("archived_memory", makeArrowTable(dummy, { schema: archiveSchema }));
  await am.delete("id = '00000000-0000-0000-0000-000000000000'");
  console.log("  ✅ archived_memory 重建完成（原 810 行数据已损坏，已清空）");

  // ═══════════════════════════════════════════════════════════
  // 2. refined_memory — 迁移旧 schema → 新 schema
  // ═══════════════════════════════════════════════════════════
  console.log("\n[Fix] refined_memory → 迁移");
  const memSchema = new Schema([
    new Field("id", new Utf8(), false),
    new Field("content", new Utf8(), false),
    new Field("embedding", new FixedSizeList(1024, new Field("item", new Float32(), false)), false),
    new Field("score", new Float32(), false),
    new Field("tags", new List(new Field("item", new Utf8(), true)), false),
    new Field("createdAt", new Int64(), false),
    new Field("updatedAt", new Int64(), false),
    new Field("sourceFragments", new List(new Field("item", new Utf8(), true)), false),
    new Field("type", new Utf8(), true),
    new Field("abstract", new Utf8(), true),
    new Field("overview", new Utf8(), true),
  ]);

  // 读旧数据
  let oldRows: any[] = [];
  try {
    const oldRm = await db.openTable("refined_memory");
    oldRows = await oldRm.query().toArray();
    console.log("  读旧数据", oldRows.length, "行");
  } catch {}
  await db.dropTable("refined_memory").catch(() => {});

  // 建新表 + 写入迁移数据
  const initDummy = [{
    id: "00000000-0000-0000-0000-000000000000",
    content: " ",
    embedding: new Float32Array(1024),
    score: 0, tags: ["x"], createdAt: BigInt(0), updatedAt: BigInt(0),
    sourceFragments: ["x"], type: "memory", abstract: null, overview: null,
  }];
  const rm = await db.createTable("refined_memory", makeArrowTable(initDummy, { schema: memSchema }));
  await rm.delete("id = '00000000-0000-0000-0000-000000000000'");

  for (const row of oldRows) {
    await rm.add([{
      id: row.id,
      content: String(row.content || ""),
      embedding: toFloat32Arr(row.embedding),
      score: Number(row.score) || 0,
      tags: row.tags || [],
      createdAt: BigInt(row.createdAt ?? Date.now()),
      updatedAt: BigInt(row.updatedAt ?? Date.now()),
      sourceFragments: row.sourceFragments || [],
      type: String(row.type || "memory"),
      abstract: row.abstract || null,
      overview: row.overview || null,
    }]);
  }
  console.log("  ✅ refined_memory 迁移完成，", oldRows.length, "行");

  // ═══════════════════════════════════════════════════════════
  // 3. session_summaries — 迁移
  // ═══════════════════════════════════════════════════════════
  console.log("\n[Fix] session_summaries → 迁移");
  const ssSchema = new Schema([
    new Field("id", new Utf8(), false),
    new Field("content", new Utf8(), false),
    new Field("embedding", new FixedSizeList(1024, new Field("item", new Float32(), false)), false),
    new Field("summary", new Utf8(), true),
    new Field("sessionId", new Utf8(), false),
    new Field("createdAt", new Int64(), false),
    new Field("updatedAt", new Int64(), false),
    new Field("tag", new Utf8(), true),
  ]);
  let ssRows: any[] = [];
  try {
    const oldSs = await db.openTable("session_summaries");
    ssRows = await oldSs.query().toArray();
    console.log("  读旧数据", ssRows.length, "行");
  } catch {}
  await db.dropTable("session_summaries").catch(() => {});

  const ssDummy = [{
    id: "00000000-0000-0000-0000-000000000000",
    content: " ",
    embedding: new Float32Array(1024),
    summary: null, sessionId: " ",
    createdAt: BigInt(0), updatedAt: BigInt(0), tag: null,
  }];
  const ss = await db.createTable("session_summaries", makeArrowTable(ssDummy, { schema: ssSchema }));
  await ss.delete("id = '00000000-0000-0000-0000-000000000000'");
  for (const row of ssRows) {
    await ss.add([{
      id: row.id,
      content: String(row.content || ""),
      embedding: toFloat32Arr(row.embedding),
      summary: row.summary || null,
      sessionId: String(row.sessionId || ""),
      createdAt: BigInt(row.createdAt ?? Date.now()),
      updatedAt: BigInt(row.updatedAt ?? Date.now()),
      tag: row.tag || null,
    }]);
  }
  console.log("  ✅ session_summaries 迁移完成，", ssRows.length, "行");

  // ═══════════════════════════════════════════════════════════
  // 4. resources / skills — 补 embedding 列（无数据，空表）
  // ═══════════════════════════════════════════════════════════
  console.log("\n[Fix] resources → 补 embedding 列");
  const resSchema = new Schema([
    new Field("id", new Utf8(), false),
    new Field("content", new Utf8(), false),
    new Field("embedding", new FixedSizeList(1024, new Field("item", new Float32(), false)), false),
    new Field("sourceUrl", new Utf8(), true),
    new Field("createdAt", new Int64(), false),
    new Field("updatedAt", new Int64(), false),
  ]);
  await db.dropTable("resources").catch(() => {});
  const resDummy = [{
    id: "00000000-0000-0000-0000-000000000000",
    content: " ", embedding: new Float32Array(1024),
    sourceUrl: null, createdAt: BigInt(0), updatedAt: BigInt(0),
  }];
  await db.createTable("resources", makeArrowTable(resDummy, { schema: resSchema }));
  await (await db.openTable("resources")).delete("id = '00000000-0000-0000-0000-000000000000'");

  console.log("[Fix] skills → 补 embedding 列");
  const skillSchema = new Schema([
    new Field("id", new Utf8(), false),
    new Field("content", new Utf8(), false),
    new Field("embedding", new FixedSizeList(1024, new Field("item", new Float32(), false)), false),
    new Field("name", new Utf8(), true),
    new Field("description", new Utf8(), true),
    new Field("createdAt", new Int64(), false),
    new Field("updatedAt", new Int64(), false),
  ]);
  await db.dropTable("skills").catch(() => {});
  const skillDummy = [{
    id: "00000000-0000-0000-0000-000000000000",
    content: " ", embedding: new Float32Array(1024),
    name: null, description: null,
    createdAt: BigInt(0), updatedAt: BigInt(0),
  }];
  await db.createTable("skills", makeArrowTable(skillDummy, { schema: skillSchema }));
  await (await db.openTable("skills")).delete("id = '00000000-0000-0000-0000-000000000000'");

  // ═══════════════════════════════════════════════════════════
  // 5. raw_fragments — 确认
  // ═══════════════════════════════════════════════════════════
  const rf = await db.openTable("raw_fragments");
  const rfCount = await rf.countRows();
  console.log(`\n[Fix] raw_fragments → ${rfCount} 行（空表，无问题）`);

  // ═══════════════════════════════════════════════════════════
  // 6. 建索引
  // ═══════════════════════════════════════════════════════════
  console.log("\n[Fix] 建索引...");
  const indexedTables = ["refined_memory", "session_summaries"];
  for (const name of indexedTables) {
    try {
      const tbl = await db.openTable(name);
      const count = await tbl.countRows();
      if (count > 0) {
        await tbl.createIndex("embedding", { config: Index.ivfPq({ numPartitions: 1, numSubVectors: 1 }) });
        console.log(`  ✅ ${name}: ${count} 行，索引已建`);
      } else {
        console.log(`  ⏭ ${name}: 空表，跳过索引`);
      }
    } catch (e: any) {
      console.log(`  ⚠ ${name}: ${e.message.substring(0, 60)}`);
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 7. 最终验证
  // ═══════════════════════════════════════════════════════════
  console.log("\n[Fix] 最终验证...");
  for (const name of await db.tableNames()) {
    const tbl = await db.openTable(name);
    const schema = await tbl.schema();
    const embField = schema.fields.find(f => f.name === "embedding");
    const count = await tbl.countRows();
    const type = embField ? String(embField.type).substring(0, 40) : "NO_EMBEDDING";
    console.log(`  ${name}: ${count} rows | ${type}`);
  }

  console.log("\n✅ Done!");
}

main().catch(console.error);
