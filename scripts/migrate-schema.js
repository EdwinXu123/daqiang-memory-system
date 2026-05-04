/**
 * 迁移 raw_fragments 和 refined_memory 表的 schema
 * 从 List<Float64> -> FixedSizeList(768, Float32)
 * 同时处理 timestamp Int64 兼容性问题
 */
const path = require("path");

// 加载环境变量
require("dotenv").config({ path: path.join(__dirname, "../.env.local") });
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const { connect } = require("./node_modules/vectordb");
const Arrow = require("apache-arrow");

const DB_PATH = path.join(__dirname, "../data");

async function migrate() {
  const conn = await connect(DB_PATH);
  console.log("[Migrate] Connected\n");

  // ── 1. 迁移 raw_fragments ──
  console.log("[Migrate] === raw_fragments ===");
  const oldFragments = await conn.openTable("raw_fragments");
  const fragmentCount = await oldFragments.countRows();
  console.log(`[Migrate] ${fragmentCount} rows to migrate`);

  // 读取所有数据
  const fragmentData = [];
  const fragmentsSchema = oldFragments.schema;
  console.log("[Migrate] Old schema:", JSON.stringify(fragmentsSchema.fields.map(f => ({ name: f.name, type: f.type.toString() }))));

  // 用 addBatch 读取（vectordb 的标准读取方式）
  // 但 vectordb 没直接提供 "select *"，用 search + 实现全表扫描
  // 其实可以用 conn.table().then(t => t.toArray()) 查
  // 或者直接用 lance 连接器...先试试 overhead 小的方式
  try {
    const allFragments = await oldFragments.query().limit(fragmentCount).toArray();
    console.log(`[Migrate] Read ${allFragments.length} fragments`);
    for (const row of allFragments) {
      const embedding = row.embedding;
      // embedding 可能是 Float64Array 或 Array，转换为 Float32Array
      let embeddingFixed;
      if (embedding instanceof Float64Array) {
        embeddingFixed = new Float32Array(embedding);
      } else if (Array.isArray(embedding)) {
        embeddingFixed = new Float32Array(embedding);
      } else {
        // 已经是兼容类型，直接用
        embeddingFixed = embedding;
      }
      fragmentData.push({
        id: row.id,
        content: row.content ?? "",
        embedding: embeddingFixed,
        sessionId: row.sessionId ?? "",
        from: row.from ?? "",
        timestamp: String(row.timestamp ?? 0),
        tags: row.tags ?? [],
      });
    }
  } catch (err) {
    console.error("[Migrate] Read error:", err.message);
    process.exit(1);
  }

  // 删除旧表
  await conn.dropTable("raw_fragments");
  console.log("[Migrate] Dropped old raw_fragments");

  // 用显式 Schema 创建新表
  const fragmentsSchemaNew = new Arrow.Schema([
    new Arrow.Field("id", new Arrow.Utf8(), false),
    new Arrow.Field("content", new Arrow.Utf8(), false),
    new Arrow.Field("embedding", new Arrow.FixedSizeList(768, new Arrow.Field("item", new Arrow.Float32(), true)), true),
    new Arrow.Field("sessionId", new Arrow.Utf8(), false),
    new Arrow.Field("from", new Arrow.Utf8(), false),
    new Arrow.Field("timestamp", new Arrow.Int64(), false),
    new Arrow.Field("tags", new Arrow.List(new Arrow.Field("item", new Arrow.Utf8(), true)), false),
  ]);

  // 先用一行dummy数据建表
  const dummyFragment = {
    id: "00000000-0000-0000-0000-000000000000",
    content: " ",
    embedding: new Float32Array(768),
    sessionId: " ",
    from: " ",
    timestamp: "0",
    tags: ["x"],
  };
  const newFragments = await conn.createTable({
    name: "raw_fragments",
    data: [dummyFragment],
    schema: fragmentsSchemaNew,
  });
  console.log("[Migrate] Created new raw_fragments with FixedSizeList schema");

  // 删除dummy行
  await newFragments.delete("id = '00000000-0000-0000-0000-000000000000'");

  // 批量写入真实数据
  if (fragmentData.length > 0) {
    await newFragments.add(fragmentData);
    console.log(`[Migrate] Inserted ${fragmentData.length} rows into raw_fragments`);
  }

  // ── 2. 迁移 refined_memory ──
  console.log("\n[Migrate] === refined_memory ===");
  try {
    const oldMemory = await conn.openTable("refined_memory");
    const memoryCount = await oldMemory.countRows();
    console.log(`[Migrate] ${memoryCount} rows to migrate`);

    if (memoryCount > 0) {
      const allMemories = await oldMemory.query().limit(memoryCount).toArray();
      const memoryData = allMemories.map(row => {
        const embedding = row.embedding;
        let embeddingFixed;
        if (embedding instanceof Float64Array) {
          embeddingFixed = new Float32Array(embedding);
        } else if (Array.isArray(embedding)) {
          embeddingFixed = new Float32Array(embedding);
        } else {
          embeddingFixed = embedding;
        }
        return {
          id: row.id,
          content: row.content ?? "",
          embedding: embeddingFixed,
          score: row.score ?? 0,
          tags: row.tags ?? [],
          createdAt: String(row.createdAt ?? 0),
          updatedAt: String(row.updatedAt ?? 0),
          sourceFragments: row.sourceFragments ?? [],
        };
      });

      await conn.dropTable("refined_memory");
      console.log("[Migrate] Dropped old refined_memory");

      const memorySchemaNew = new Arrow.Schema([
        new Arrow.Field("id", new Arrow.Utf8(), false),
        new Arrow.Field("content", new Arrow.Utf8(), false),
        new Arrow.Field("embedding", new Arrow.FixedSizeList(768, new Arrow.Field("item", new Arrow.Float32(), true)), true),
        new Arrow.Field("score", new Arrow.Float32(), false),
        new Arrow.Field("tags", new Arrow.List(new Arrow.Field("item", new Arrow.Utf8(), true)), false),
        new Arrow.Field("createdAt", new Arrow.Int64(), false),
        new Arrow.Field("updatedAt", new Arrow.Int64(), false),
        new Arrow.Field("sourceFragments", new Arrow.List(new Arrow.Field("item", new Arrow.Utf8(), true)), false),
      ]);

      const dummyMemory = {
        id: "00000000-0000-0000-0000-000000000000",
        content: " ",
        embedding: new Float32Array(768),
        score: 0,
        tags: ["x"],
        createdAt: "0",
        updatedAt: "0",
        sourceFragments: ["x"],
      };
      const newMemory = await conn.createTable({
        name: "refined_memory",
        data: [dummyMemory],
        schema: memorySchemaNew,
      });
      await newMemory.delete("id = '00000000-0000-0000-0000-000000000000'");
      await newMemory.add(memoryData);
      console.log(`[Migrate] Inserted ${memoryData.length} rows into refined_memory`);
    }
  } catch (err) {
    console.log("[Migrate] refined_memory error:", err.message);
  }

  console.log("\n[Migrate] Done!");
  process.exit(0);
}

migrate().catch(err => {
  console.error("[Migrate] Fatal:", err);
  process.exit(1);
});
