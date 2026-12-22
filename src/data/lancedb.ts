/**
 * LanceDB 客户端封装 (JS API - @lancedb/lancedb)
 *
 * 负责：
 * 1. 数据库连接管理
 * 2. 表的创建和初始化
 * 3. 提供表访问接口
 *
 * 关键：使用 makeArrowTable + explicit schema 确保 vector 列类型一致，
 * 解决 "Table and inner RecordBatch schemas must be equivalent" 错误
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
  Int32,
  List,
  Bool,
} from "apache-arrow";
import type { Connection, Table } from "@lancedb/lancedb";

// LanceDB 类型别名：用于需要调用 LanceDB 原生 API 的场景
export type LanceDBAnyTable = any;
export type LanceDBAnyConnection = any;

/**
 * 判断 openTable 的失败是不是「表不存在」。
 * 不能把所有异常都当成表不存在：那样真出错时会走到建表分支，
 * 建表又因为同名表已存在而失败，真正的错误信息被埋掉。
 */
export function isTableNotFound(error: unknown): boolean {
  const msg = String((error as Error)?.message ?? error).toLowerCase();
  // 列/字段不存在不是「表不存在」：调用方会因此去建表，把真正的问题掩盖掉
  if (/column|field/.test(msg)) return false;
  return (
    msg.includes("not found") ||
    msg.includes("does not exist") ||
    msg.includes("no such table") ||
    msg.includes("table_not_found")
  );
}

export interface LanceDBConfig {
  /** 数据库路径 */
  dbPath: string;
}

export class LanceDBClient {
  private conn: Connection | null = null;
  private tables: Map<string, Table> = new Map();
  // 就绪标志和 init 串行化：不能拿 conn 当「已初始化」的判据，
  // init 中途失败会留下「已连接但表没建全」的半状态，之后永远不重试。
  private initialized: boolean = false;
  private initPromise: Promise<void> | null = null;

  // 暴露 conn 和 tables 供外部访问（迁移需要）
  get connection() { return this.conn; }
  get tableCache() { return this.tables; }

  constructor(private config: LanceDBConfig) {}

  /**
   * 初始化数据库连接
   */
  async connect(): Promise<void> {
    try {
      this.conn = await connect(this.config.dbPath);
      console.log(`[LanceDB] Connected to ${this.config.dbPath}`);
    } catch (error) {
      console.error("[LanceDB] Failed to connect:", error);
      throw error;
    }
  }

  /**
   * 初始化所有表
   */
  async init(): Promise<void> {
    if (this.initialized) return;
    // 并发调用只跑一份，否则同名 createTable 会撞 already exists
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.doInit();
    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private async doInit(): Promise<void> {
    if (!this.conn) {
      throw new Error("Database not connected. Call connect() first.");
    }

    try {
      await this.initFragmentsTable();
      await this.initMemoryTable();
      await this.initArchiveTable();
      await this.initSignalsTable();
      await this.initProfilesTable();
      await this.initEventsTable();
      await this.initResourceTable();  // 新增
      await this.initSkillTable();    // 新增

      // FTS 索引统一在 init 末尾创建（所有表已就绪）
      await this.createFtsIndex("raw_fragments", "content");
      await this.createFtsIndex("refined_memory", "content");
      await this.createFtsIndex("archived_memory", "content");
      await this.createFtsIndex("resources", "content");   // 新增
      await this.createFtsIndex("skills", "content");      // 新增

      this.initialized = true;
      console.log("[LanceDB] All tables initialized");
    } catch (error) {
      // 不留半状态：清掉已打开的表，下次调用从头重试
      this.tables.clear();
      this.initialized = false;
      console.error("[LanceDB] init failed, will retry on next call:", error);
      throw error;
    }
  }

  /**
   * 构建碎片表的显式 Arrow Schema
   * embedding 字段本身必须为 nullable=false（Arrow.js 对 nullable FixedSizeList 有 bug）
   * 内部数据用 Float32 的普通数组传入即可
   */
  private buildFragmentsSchema(): Schema {
    return new Schema([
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
      // 失败重试：失败计数 + 下次可重试时间（毫秒时间戳，0=立即可试）
      new Field("dream_attempts", new Int64(), false),
      new Field("dream_retry_after", new Int64(), false),
    ]);
  }

  /**
   * 构建记忆表的显式 Arrow Schema
   */
  private buildMemorySchema(): Schema {
    return new Schema([
      new Field("id", new Utf8(), false),
      new Field("content", new Utf8(), false),
      new Field("embedding", new FixedSizeList(1024, new Field("item", new Float32(), false)), false),
      new Field("score", new Float32(), false),
      new Field("tags", new List(new Field("item", new Utf8(), true)), false),
      new Field("createdAt", new Int64(), false),
      new Field("updatedAt", new Int64(), false),
      new Field("sourceFragments", new List(new Field("item", new Utf8(), true)), false),
      new Field("type", new Utf8(), true), // nullable: memory/resource/skill
      new Field("abstract", new Utf8(), true), // L0: one-line summary (nullable)
      new Field("overview", new Utf8(), true), // L1: core overview (nullable)
      new Field("isPermanent", new Bool(), true), // 永久记忆：true 时不参与降级/清理（nullable 兼容旧数据）
      new Field("validAt", new Int64(), true), // 事实生效时间（0/nullable 兼容旧数据）
      new Field("invalidAt", new Int64(), true), // 事实失效时间：0 = 仍有效
    ]);
  }

  /**
   * 用 Arrow Table 创建表
   * embedding 字段必须为 nullable=false（Arrow.js 对 nullable FixedSizeList 有 bug）
   */
  private async createTableWithSchema(
    tableName: string,
    schema: Schema,
    dummyData: Record<string, unknown>[]
  ): Promise<Table> {
    // 必须带显式 schema：从 dummy 行推断会把 embedding 建成 List<Float64>，
    // 之后既建不出向量索引、写入也不匹配（LanceDB 实测）
    const arrow = makeArrowTable(dummyData as any[], { schema });
    const table = await this.conn!.createTable(tableName, arrow);
    await table.delete("id = '00000000-0000-0000-0000-000000000000'");
    return table;
  }

  /**
   * 初始化碎片表（Layer 4）
   */
  private async initFragmentsTable(): Promise<void> {
    const tableName = "raw_fragments";

    try {
      const table = await this.conn!.openTable(tableName);
      const schema = await table.schema();
      const existingFields = schema.fields.map((f) => f.name);
      const hasIsDreamed = existingFields.includes("is_dreamed");
      const hasIsFailed = existingFields.includes("is_failed");
      const hasAgent = existingFields.includes("agent");
      const hasIsExpired = existingFields.includes("is_expired");
      const hasDreamAttempts = existingFields.includes("dream_attempts");
      const hasDreamRetryAfter = existingFields.includes("dream_retry_after");

      if (hasIsDreamed && hasIsFailed && hasAgent && hasIsExpired && hasDreamAttempts && hasDreamRetryAfter) {
        this.tables.set(tableName, table);
        console.log(`[LanceDB] Opened existing table: ${tableName}`);
      } else {
        // 用 addColumns 补缺列（0.10.0 实测可用）。绝不「读全量 → 删表 → 重建 → 写回」：
        // 旧实现在写回失败时会把整张 L4 碎片表换成空表，而且会重置 agent/is_dreamed 等已有列
        const missing: Array<{ name: string; valueSql: string }> = [];
        if (!hasIsDreamed) missing.push({ name: "is_dreamed", valueSql: "false" });
        if (!hasIsFailed) missing.push({ name: "is_failed", valueSql: "false" });
        if (!hasAgent) missing.push({ name: "agent", valueSql: "'unknown'" });
        if (!hasIsExpired) missing.push({ name: "is_expired", valueSql: "false" });
        if (!hasDreamAttempts) missing.push({ name: "dream_attempts", valueSql: "0" });
        if (!hasDreamRetryAfter) missing.push({ name: "dream_retry_after", valueSql: "0" });
        console.log(`[LanceDB] ${tableName} 缺列 [${missing.map(m => m.name).join(", ")}]，用 addColumns 补齐`);
        await table.addColumns(missing);
        this.tables.set(tableName, table);
        console.log(`[LanceDB] Opened existing table: ${tableName} (columns added)`);
      }
    } catch (e: any) {
      // 只有「表确实不存在」才建新表；打不开（锁/IO/权限）必须原样抛出，
      // 否则会误建同名表或掩盖真实错误
      const names = await this.conn!.tableNames();
      if (names.includes(tableName)) {
        throw e;
      }
      console.log(`[LanceDB] Creating table: ${tableName} with explicit schema`);
      const schema = this.buildFragmentsSchema();
      const dummyData = [
        {
          id: "00000000-0000-0000-0000-000000000000",
          content: " ",
          embedding: Array(1024).fill(0),
          sessionId: " ",
          from: " ",
          timestamp: BigInt(0),
          tags: ["x"],
          is_dreamed: false,
          is_failed: false,
          agent: "system",
          is_expired: false,
          dream_attempts: 0,
          dream_retry_after: BigInt(0),
        },
      ];
      const table = await this.createTableWithSchema(tableName, schema, dummyData);
      this.tables.set(tableName, table);
      console.log(`[LanceDB] Table ${tableName} created with explicit schema`);
    }

    await this.createVectorIndex(tableName, "embedding");
  }

  /**
   * 初始化记忆表（Layer 2）
   *
   * ⚠️ 加字段只能用 addColumns（Lance 的 ADD COLUMN），绝不能「读全量 → 删表 → 重建 → 写回」。
   * 2026-12-15 在真实库副本上实测：旧的读全量再重建，一旦写回失败整张 L2 就被换成空表（1877 条记忆丢失风险）；
   * 而 addColumns 在 1877 行上 134ms 完成，原数据、embedding 类型（FixedSizeList 1024 × Float32）完全不变。
   */
  private async initMemoryTable(): Promise<void> {
    const tableName = "refined_memory";

    let existingTable: Table | null = null;
    try {
      existingTable = await this.conn!.openTable(tableName);
    } catch (e) {
      if (!isTableNotFound(e)) throw e;
      existingTable = null;
    }

    if (!existingTable) {
      console.log(`[LanceDB] Creating table: ${tableName}`);
      // 必须带显式 schema 建表：靠 dummy 行推断会把 embedding 推成 List<Float64>，
      // 那样向量索引建不出来（实测报 no indices supported for List(Float64)）。
      const dummyRow = {
        id: "00000000-0000-0000-0000-000000000000",
        content: " ",
        embedding: Array(1024).fill(0),
        score: 0,
        tags: ["x"],
        createdAt: BigInt(0),
        updatedAt: BigInt(0),
        sourceFragments: ["x"],
        type: "",
        abstract: "",
        overview: "",
        isPermanent: false,
        validAt: BigInt(0),
        invalidAt: BigInt(0),
      };
      const table = await this.conn!.createTable(
        tableName,
        makeArrowTable([dummyRow], { schema: this.buildMemorySchema() })
      );
      await table.delete("id = '00000000-0000-0000-0000-000000000000'");
      this.tables.set(tableName, table);
      console.log(`[LanceDB] Table ${tableName} created`);
      await this.createVectorIndex(tableName, "embedding");
      return;
    }

    // 用 schema 而不是样例行判断字段：空表也能正确判定，不会误判成「缺全部字段」
    const schema = await existingTable.schema();
    const fieldNames = schema.fields.map((f) => f.name);
    const has = (name: string) => fieldNames.includes(name);

    const missingColumns: { name: string; valueSql: string }[] = [];
    if (!has("type")) missingColumns.push({ name: "type", valueSql: "'memory'" });
    if (!has("abstract")) missingColumns.push({ name: "abstract", valueSql: "''" });
    if (!has("overview")) missingColumns.push({ name: "overview", valueSql: "''" });
    if (!has("isPermanent")) missingColumns.push({ name: "isPermanent", valueSql: "false" });
    if (!has("validAt")) missingColumns.push({ name: "validAt", valueSql: "0" });
    if (!has("invalidAt")) missingColumns.push({ name: "invalidAt", valueSql: "0" });

    if (missingColumns.length === 0) {
      this.tables.set(tableName, existingTable);
      console.log(`[LanceDB] Opened existing table: ${tableName}`);
    } else {
      console.log(`[LanceDB] Table ${tableName} needs migration, adding columns: ${missingColumns.map((c) => c.name).join(", ")}`);
      const rowsBefore = await (existingTable as any).countRows();
      await existingTable.addColumns(missingColumns);
      const reopened = await this.conn!.openTable(tableName);
      const rowsAfter = await (reopened as any).countRows();
      if (rowsAfter < rowsBefore) {
        throw new Error(`[LanceDB] 迁移后行数变少: ${rowsBefore} -> ${rowsAfter}，请检查 ${tableName}`);
      }
      this.tables.set(tableName, reopened);
      console.log(`[LanceDB] Table ${tableName} migrated: +${missingColumns.length} columns, ${rowsAfter} rows intact`);
    }

    await this.createVectorIndex(tableName, "embedding");
  }

  /**
   * 初始化归档表（Layer 3）
   */
  private async initArchiveTable(): Promise<void> {
    const tableName = "archived_memory";

    try {
      this.tables.set(tableName, await this.conn!.openTable(tableName));
      console.log(`[LanceDB] Opened existing table: ${tableName}`);
    } catch (e) {
      if (!isTableNotFound(e)) throw e;
      console.log(`[LanceDB] Creating table: ${tableName}`);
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
      // 必须带显式 schema 建表。以前用 createTable(dummyData) 靠推断：
      // embedding 被推断成 List<Float64>，向量检索直接报
      // "No vector column found to match with the query vector dimension: 1024"。
      // （createEmptyTable 在 apache-arrow 上报 collectDictionaries 崩溃，makeArrowTable 这条路可用）
      const dummyData = [
        {
          id: "00000000-0000-0000-0000-000000000000",
          content: " ",
          embedding: Array(1024).fill(0),
          score: 0,
          reason: " ",
          originalScore: 0,
          demotedAt: BigInt(0),
          lastReferenced: BigInt(0),
          nextReviewAt: BigInt(0),
          sourceFragments: ["x"],
        },
      ];
      const table = await this.conn!.createTable(tableName, makeArrowTable(dummyData, { schema: archiveSchema }));
      // 必须删掉 dummy 行，否则它作为全零向量的幽灵记录永久留在 L3（会被检索/恢复当成真归档）
      await table.delete("id = '00000000-0000-0000-0000-000000000000'");
      this.tables.set(tableName, table);
      console.log(`[LanceDB] Table ${tableName} created with explicit schema`);
    }

    await this.createVectorIndex(tableName, "embedding");
  }

  /**
   * 初始化碎片信号表（recall 信号）
   */
  private async initSignalsTable(): Promise<void> {
    const tableName = "fragment_signals";

    try {
      this.tables.set(tableName, await this.conn!.openTable(tableName));
      console.log(`[LanceDB] Opened existing table: ${tableName}`);
    } catch (e) {
      if (!isTableNotFound(e)) throw e;
      console.log(`[LanceDB] Creating table: ${tableName}`);
      const signalsSchema = new Schema([
        new Field("id", new Utf8(), false),
        new Field("fragmentId", new Utf8(), false),
        new Field("query", new Utf8(), false),
        new Field("queryHash", new Utf8(), false),
        new Field("relevanceScore", new Float32(), false),
        new Field("retrievedAt", new Int64(), false),
        new Field("sessionKey", new Utf8(), false),
      ]);
      const dummyData = [
        {
          id: "00000000-0000-0000-0000-000000000000",
          fragmentId: "00000000-0000-0000-0000-000000000000",
          query: " ",
          queryHash: "0",
          relevanceScore: 0,
          retrievedAt: BigInt(0),
          sessionKey: " ",
        },
      ];
      const table = await this.createTableWithSchema(tableName, signalsSchema, dummyData);
      this.tables.set(tableName, table);
      console.log(`[LanceDB] Table ${tableName} created with schema`);
    }
  }

  /**
   * 连接为空时自动重连。
   * 背景（2026-10-24）：close() 会把 conn 置 null，而某些调用方（如 OpenClaw hook
   * 生成会话摘要后调 ms.close()）会对共享单例误用 close()，导致之后所有表访问
   * 全部抛 "Not connected"。这里做防御性重连，别让一次误用废掉整个进程。
   */
  private connectingPromise: Promise<void> | null = null;

  private async ensureConnected(): Promise<void> {
    if (this.initialized) return;
    if (this.connectingPromise) {
      await this.connectingPromise;
      return;
    }
    console.log("[LanceDB] 连接为空，自动重连...");
    this.connectingPromise = (async () => {
      if (!this.conn) await this.connect();
      await this.init();
    })();
    try {
      await this.connectingPromise;
    } finally {
      this.connectingPromise = null;
    }
  }

  /**
   * 通用：打开任意表
   */
  async openTable(tableName: string): Promise<Table> {
    await this.ensureConnected();
    return await this.conn!.openTable(tableName);
  }

  /**
   * 获取碎片表
   */
  async getFragmentsTable(): Promise<Table> {
    return await this.openTable("raw_fragments");
  }

  /**
   * 获取记忆表
   */
  async getMemoryTable(): Promise<Table> {
    await this.ensureConnected();
    return await this.conn!.openTable("refined_memory");
  }

  /**
   * 获取归档表
   */
  async getArchiveTable(): Promise<Table> {
    await this.ensureConnected();
    return await this.conn!.openTable("archived_memory");
  }

  /**
   * 获取信号表
   */
  async getSignalsTable(): Promise<Table> {
    await this.ensureConnected();
    return await this.conn!.openTable("fragment_signals");
  }

  /**
   * 为指定表创建向量索引（动态 numPartitions + 数据量不足时跳过）
   */
  async createVectorIndex(tableName: string, column: string = "embedding"): Promise<void> {
    const table = this.tables.get(tableName);
    if (!table) {
      console.log(`[LanceDB] createVectorIndex: table ${tableName} not found, skipping`);
      return;
    }

    // 向量索引同样只在缺失时创建（2026-10-24 修复）。
    // 原先每次启动都无条件重建：refined_memory 一次就是 1.2MB 索引 + 全量向量重编码，
    // 实测每次启动 +1 个 _indices 目录，累计堆了 1280 个。
    // 需要强制重建时设 FORCE_REBUILD_VECTOR=1。
    if (process.env.FORCE_REBUILD_VECTOR !== "1") {
      try {
        const existing = await (table as any).listIndices?.();
        if (Array.isArray(existing)) {
          const hit = existing.find(
            (idx: any) => Array.isArray(idx.columns) && idx.columns.includes(column)
          );
          if (hit) {
            console.log(`[LanceDB] 向量索引已存在，跳过重建: ${tableName}.${column} (${hit.name})`);
            return;
          }
        }
      } catch (e: any) {
        console.log(`[LanceDB] listIndices 失败，继续尝试建向量索引 ${tableName}.${column}: ${e.message}`);
      }
    }

    try {
      // 数据量不足时跳过向量索引（PQ 需要至少 256 行）
      const rowCount = await (table as any).countRows();
      if (rowCount < 256) {
        console.log(`[LanceDB] ${tableName}: ${rowCount} 行 < 256，跳过向量索引`);
        return;
      }

      // 动态计算 numPartitions：不超过 sqrt(rowCount)，上限 100
      const suggested = Math.floor(Math.sqrt(rowCount));
      const numPartitions = Math.min(100, Math.max(10, suggested));
      await (table as any).createIndex(column, { numPartitions });
      console.log(`[LanceDB] Vector index created on ${tableName}.${column} (rows=${rowCount}, partitions=${numPartitions})`);
    } catch (error) {
      console.log(`[LanceDB] Vector index on ${tableName}.${column} skipped: ${(error as Error).message}`);
    }
  }

  /**
   * 为指定表创建 FTS 全文搜索索引
   * 必须建在 content 列上，建好后可用 table.search(query, 'fts', ['content']) 查询
   */
  async createFtsIndex(tableName: string, column: string = "content"): Promise<void> {
    const table = this.tables.get(tableName);
    if (!table) {
      console.log(`[LanceDB] createFtsIndex: table ${tableName} not found, skipping`);
      return;
    }

    // 索引已存在就跳过重建。
    // 2026-10-24 修复：原先每次启动都无条件 createIndex，每次都生成新版本文件，
    // 实测 refined_memory 堆到 8932 个文件 / 831M（只有 1014 条数据），resources/skills
    // 一条数据没有也各占 3750 个文件。每次启动浪费约 48 个文件。
    // 真需要重建时设 FORCE_REBUILD_FTS=1（比如索引损坏）。
    if (process.env.FORCE_REBUILD_FTS !== "1") {
      try {
        const existing = await (table as any).listIndices?.();
        if (Array.isArray(existing)) {
          const hit = existing.find(
            (idx: any) => Array.isArray(idx.columns) && idx.columns.includes(column)
          );
          if (hit) {
            console.log(`[LanceDB] 索引已存在，跳过重建: ${tableName}.${column} (${hit.name})`);
            return;
          }
        }
      } catch (e: any) {
        console.log(`[LanceDB] listIndices 失败，继续尝试建索引 ${tableName}.${column}: ${e.message}`);
      }
    }

    try {
      const ftsIndex = Index.fts({});
      await (table as any).createIndex(column, { config: ftsIndex });
      console.log(`[LanceDB] FTS index created on ${tableName}.${column}`);
    } catch (error) {
      console.log(`[LanceDB] FTS index on ${tableName}.${column} skipped: ${(error as Error).message}`);
    }
  }

  /**
   * 初始化 profiles 表
   */
  private async initProfilesTable(): Promise<void> {
    const tableName = "profiles";

    try {
      this.tables.set(tableName, await this.conn!.openTable(tableName));
      console.log(`[LanceDB] Opened existing table: ${tableName}`);
    } catch (e) {
      if (!isTableNotFound(e)) throw e;
      console.log(`[LanceDB] Creating table: ${tableName}`);
      const { makeArrowTable } = await import("@lancedb/lancedb");
      const schema = new Schema([
        new Field("id", new Utf8(), false),
        new Field("facet_type", new Utf8(), false),
        new Field("key", new Utf8(), false),
        new Field("value", new Utf8(), false),
        new Field("confidence", new Float32(), false),
        new Field("evidence_count", new Int64(), false),
        new Field("stability", new Float32(), false),
        new Field("state", new Utf8(), false),
        new Field("user_state", new Utf8(), false),
        new Field("first_seen_at", new Int64(), false),
        new Field("last_seen_at", new Int64(), false),
      ]);
      const dummyData = [{
        id: "00000000-0000-0000-0000-000000000000",
        facet_type: "x",
        key: "x",
        value: "x",
        confidence: 0.5,
        evidence_count: BigInt(1),
        stability: 0.0,
        state: "active",
        user_state: "auto",
        first_seen_at: BigInt(0),
        last_seen_at: BigInt(0),
      }];
      const table = await this.conn!.createTable(tableName, dummyData);
      await table.delete("id = '00000000-0000-0000-0000-000000000000'");
      this.tables.set(tableName, table);
      console.log(`[LanceDB] Table ${tableName} created with explicit schema`);
    }
  }

  /**
   * 初始化 events 表
   */
  private async initEventsTable(): Promise<void> {
    const tableName = "events";

    try {
      const table = await this.conn!.openTable(tableName);
      // 检查 schema 是否完整（是否有 subject / timestamp_ref 列）
      const schema = await table.schema();
      const fieldNames = schema.fields.map(f => f.name);
      if (fieldNames.includes("subject") && fieldNames.includes("timestamp_ref")) {
        this.tables.set(tableName, table);
        console.log(`[LanceDB] Opened existing table: ${tableName}`);
        return;
      }
      // schema 不完整：只补缺列（addColumns），不再「读全量 → 删表 → 重建 → 逐行写回」
      // —— 旧实现在 drop 之后任何一行写失败都会丢事件，且 catch 会掩盖真实错误
      console.log(`[LanceDB] events table needs migration (${fieldNames.join(", ")} → 8列)`);
      const missing: Array<{ name: string; valueSql: string }> = [];
      // valueSql 必须显式转成 Utf8：直接写 NULL 会建成 Null 类型列，之后写 null 报错
      if (!fieldNames.includes("subject")) missing.push({ name: "subject", valueSql: "CAST(NULL AS string)" });
      if (!fieldNames.includes("timestamp_ref")) missing.push({ name: "timestamp_ref", valueSql: "CAST(NULL AS string)" });
      await table.addColumns(missing);
      this.tables.set(tableName, table);
      console.log(`[LanceDB] events table migrated via addColumns (${missing.map(m => m.name).join(", ")})`);
      return;
    } catch (e: any) {
      // 表存在但打不开 = 真错误，不能当成「不存在」去覆盖建表
      const names = await this.conn!.tableNames();
      if (names.includes(tableName)) {
        throw e;
      }
      console.log(`[LanceDB] Creating table: ${tableName}`);
      const { Schema, Field, Utf8, Float32, Int64 } = await import("apache-arrow");
      const { makeArrowTable } = await import("@lancedb/lancedb");
      const schemaNew = new Schema([
        new Field("id", new Utf8(), false),
        new Field("event_type", new Utf8(), false),
        new Field("content", new Utf8(), false),
        new Field("subject", new Utf8(), true),
        new Field("timestamp_ref", new Utf8(), true),
        new Field("confidence", new Float32(), false),
        new Field("source_fragment_ids_json", new Utf8(), false),
        new Field("created_at", new Int64(), false),
      ]);
      const dummyData = [{
        id: "00000000-0000-0000-0000-000000000000",
        event_type: "fact",
        content: "x",
        subject: null,
        timestamp_ref: null,
        confidence: 0.5,
        source_fragment_ids_json: JSON.stringify([]),
        created_at: BigInt(0),
      }];
      const table = await this.conn!.createTable(tableName, makeArrowTable(dummyData, { schema: schemaNew }));
      await table.delete("id = '00000000-0000-0000-0000-000000000000'");
      this.tables.set(tableName, table);
      console.log(`[LanceDB] Table ${tableName} created with explicit schema`);
    }
  }

  /**
   * 关闭数据库连接
   */
  async close(): Promise<void> {
    // 等正在进行的 init 结束：否则它会在 close 之后把表塞回 tables、把 initialized 置 true
    if (this.connectingPromise) {
      try { await this.connectingPromise; } catch { /* init 失败也没关系，下面照样关 */ }
    }
    // 真正释放原生资源：只丢引用要等 GC，长驻进程会反复泄漏连接和索引内存
    for (const table of this.tables.values()) {
      try { await (table as any).close?.(); } catch { /* ignore */ }
    }
    this.tables.clear();
    if (this.conn) {
      try { await (this.conn as any).close?.(); } catch { /* ignore */ }
      this.conn = null;
      console.log("[LanceDB] Connection closed");
    }
    this.initialized = false;
  }

  // ========================================
  // Resource 表操作
  // ========================================

  private buildResourceSchema(): Schema {
    return new Schema([
      new Field("id", new Utf8(), false),
      new Field("title", new Utf8(), false),
      new Field("url", new Utf8(), true),
      new Field("content", new Utf8(), false),
      new Field("embedding", new FixedSizeList(1024, new Field("item", new Float32(), false)), false),
      new Field("score", new Float32(), false),
      new Field("tags", new List(new Field("item", new Utf8(), true)), false),
      new Field("resourceType", new Utf8(), false),
      new Field("sourcePath", new Utf8(), true),
      new Field("createdAt", new Int64(), false),
      new Field("updatedAt", new Int64(), false),
    ]);
  }

  private async initResourceTable(): Promise<void> {
    const tableName = "resources";

    let existing: Table | null = null;
    try {
      existing = await this.conn!.openTable(tableName);
    } catch (e) {
      if (!isTableNotFound(e)) throw e;
    }

    if (existing) {
      // 老库的 resources 表可能是早期 5 列版本：直接 add 会报
      // "Table and inner RecordBatch schemas must be equivalent"，写入全失败。
      const have = new Set((await existing.schema()).fields.map((f) => f.name));
      const missing = this.buildResourceSchema().fields.map((f) => f.name).filter((n) => !have.has(n));
      if (missing.length === 0) {
        this.tables.set(tableName, existing);
        console.log(`[LanceDB] Opened existing table: ${tableName}`);
        return;
      }
      const rows = await existing.countRows();
      if (rows > 0) {
        // 有数据不擅自重建，先把问题喊出来
        throw new Error(`resources 表缺列 [${missing.join(", ")}] 且有 ${rows} 行数据，需先迁移`);
      }
      await this.conn!.dropTable(tableName);
      console.log(`[LanceDB] resources 表结构过旧且为空（缺 [${missing.join(", ")}]），已重建`);
    }

    console.log(`[LanceDB] Creating table: ${tableName}`);
    const { makeArrowTable } = await import("@lancedb/lancedb");
    const schema = this.buildResourceSchema();
    const dummyData = [{
      id: "00000000-0000-0000-0000-000000000000",
      title: "x",
      url: "",
      content: "x",
      embedding: new Array(1024).fill(0),
      score: 0.5,
      tags: ["x"],
      resourceType: "doc",
      sourcePath: "",
      createdAt: BigInt(0),
      updatedAt: BigInt(0),
    }];
    // 必须带显式 schema 建表：否则 tags 会被推断成 Utf8，ResourceStore 写数组时直接报错
    const table = await this.conn!.createTable(tableName, makeArrowTable(dummyData, { schema }));
    await table.delete("id = '00000000-0000-0000-0000-000000000000'");
    this.tables.set(tableName, table);
    console.log(`[LanceDB] Table ${tableName} created with explicit schema`);

    // 资源表也有 embedding 列，行数够了就建向量索引（不足 256 行会自动跳过）
    await this.createVectorIndex(tableName, "embedding");
  }

  async getResourceTable(): Promise<Table> {
    await this.ensureConnected();
    const table = this.tables.get("resources");
    if (!table) {
      throw new Error("Resources table not initialized. Call init() first.");
    }
    return table;
  }

  // ========================================
  // Skill 表操作
  // ========================================

  private buildSkillSchema(): Schema {
    return new Schema([
      new Field("id", new Utf8(), false),
      new Field("name", new Utf8(), false),
      new Field("description", new Utf8(), false),
      new Field("category", new Utf8(), false),
      new Field("content", new Utf8(), false),
      new Field("embedding", new FixedSizeList(1024, new Field("item", new Float32(), false)), false),
      new Field("tags", new List(new Field("item", new Utf8(), true)), false),
      new Field("triggers", new List(new Field("item", new Utf8(), true)), false),
      new Field("isSystem", new Bool(), false),
      new Field("sourcePath", new Utf8(), true),
      new Field("createdAt", new Int64(), false),
      new Field("updatedAt", new Int64(), false),
      new Field("usageCount", new Int64(), false),
      new Field("lastUsedAt", new Int64(), true),
    ]);
  }

  private async initSkillTable(): Promise<void> {
    const tableName = "skills";

    let existing: Table | null = null;
    try {
      existing = await this.conn!.openTable(tableName);
    } catch (e) {
      if (!isTableNotFound(e)) throw e;
    }

    if (existing) {
      // 老库的 skills 表可能是早期 7 列版本：写入时多余列被静默丢弃、
      // incrementUsage 还会直接报 Column 'usageCount' does not exist。
      const have = new Set((await existing.schema()).fields.map((f) => f.name));
      const missing = this.buildSkillSchema().fields.map((f) => f.name).filter((n) => !have.has(n));
      if (missing.length === 0) {
        this.tables.set(tableName, existing);
        console.log(`[LanceDB] Opened existing table: ${tableName}`);
        return;
      }
      const rows = await existing.countRows();
      if (rows > 0) {
        throw new Error(`skills 表缺列 [${missing.join(", ")}] 且有 ${rows} 行数据，需先迁移`);
      }
      await this.conn!.dropTable(tableName);
      console.log(`[LanceDB] skills 表结构过旧且为空（缺 [${missing.join(", ")}]），已重建`);
    }

    console.log(`[LanceDB] Creating table: ${tableName}`);
    const { makeArrowTable } = await import("@lancedb/lancedb");
    const schema = this.buildSkillSchema();
    const dummyData = [{
      id: "00000000-0000-0000-0000-000000000000",
      name: "x",
      description: "x",
      category: "other",
      content: "x",
      embedding: new Array(1024).fill(0),
      tags: ["x"],
      triggers: ["x"],
      isSystem: false,
      sourcePath: "",
      createdAt: BigInt(0),
      updatedAt: BigInt(0),
      usageCount: BigInt(0),
      lastUsedAt: BigInt(0),
    }];
    // 必须带显式 schema 建表：否则 tags/triggers 会被推断成 Utf8，SkillStore 写数组时直接报错
    const table = await this.conn!.createTable(tableName, makeArrowTable(dummyData, { schema }));
    await table.delete("id = '00000000-0000-0000-0000-000000000000'");
    this.tables.set(tableName, table);
    console.log(`[LanceDB] Table ${tableName} created with explicit schema`);

    // 技能表同样有 embedding 列，行数够了就建向量索引（不足 256 行会自动跳过）
    await this.createVectorIndex(tableName, "embedding");
  }

  async getSkillTable(): Promise<Table> {
    await this.ensureConnected();
    const table = this.tables.get("skills");
    if (!table) {
      throw new Error("Skills table not initialized. Call init() first.");
    }
    return table;
  }

  /**
   * 检查是否已连接
   */
  isConnected(): boolean {
    return this.conn !== null;
  }
}

/**
 * 创建并初始化 LanceDB 客户端
 */
export async function createLanceDBClient(dbPath: string): Promise<LanceDBClient> {
  const client = new LanceDBClient({ dbPath });
  await client.connect();
  await client.init();
  return client;
}
