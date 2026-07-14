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
  List,
  Bool,
} from "apache-arrow";
import type { Connection, Table } from "@lancedb/lancedb";

export interface LanceDBConfig {
  /** 数据库路径 */
  dbPath: string;
}

export class LanceDBClient {
  private conn: Connection | null = null;
  private tables: Map<string, Table> = new Map();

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
    if (!this.conn) {
      throw new Error("Database not connected. Call connect() first.");
    }

    await this.initFragmentsTable();
    await this.initMemoryTable();
    await this.initArchiveTable();
    await this.initSignalsTable();
    await this.initSessionSummariesTable();
    await this.initProfilesTable();

    // FTS 索引统一在 init 末尾创建（所有表已就绪）
    await this.createFtsIndex("raw_fragments", "content");
    await this.createFtsIndex("refined_memory", "content");
    await this.createFtsIndex("archived_memory", "content");
    await this.createFtsIndex("session_summaries", "content");

    console.log("[LanceDB] All tables initialized");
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
    const arrowTable = makeArrowTable(dummyData, { schema });
    const table = await this.conn!.createTable(tableName, arrowTable);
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

      if (hasIsDreamed && hasIsFailed && hasAgent && hasIsExpired) {
        this.tables.set(tableName, table);
        console.log(`[LanceDB] Opened existing table: ${tableName}`);
      } else {
        // addColumns hangs on this LanceDB version; migrate via re-insert
        console.log(`[LanceDB] Old schema detected for ${tableName}, migrating data...`);
        const oldRecords = await table.query().select(["id", "content", "embedding", "sessionId", "from", "timestamp", "tags"]).toArray();
        const migrated = oldRecords.map((r: Record<string, unknown>) => ({
          id: r.id,
          content: r.content,
          embedding: r.embedding,
          sessionId: r.sessionId,
          from: r.from,
          timestamp: r.timestamp,
          tags: r.tags ?? [],
          is_dreamed: false,
          is_failed: false,
          agent: (r.agent as string) ?? "unknown",
          is_expired: false,
        }));
        await this.conn!.dropTable(tableName);
        console.log(`[LanceDB] Dropped old ${tableName} (${oldRecords.length} records queued for re-insert)`);

        const newSchema = this.buildFragmentsSchema();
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
          },
        ];
        const newTable = await this.createTableWithSchema(tableName, newSchema, dummyData);

        if (migrated.length > 0) {
          const arrowTable = makeArrowTable(migrated, { schema: newSchema });
          await newTable.add(arrowTable);
          console.log(`[LanceDB] Re-inserted ${migrated.length} records into ${tableName}`);
        }

        this.tables.set(tableName, newTable);
      }
    } catch {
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
   */
  private async initMemoryTable(): Promise<void> {
    const tableName = "refined_memory";

    try {
      this.tables.set(tableName, await this.conn!.openTable(tableName));
      console.log(`[LanceDB] Opened existing table: ${tableName}`);
    } catch {
      console.log(`[LanceDB] Creating table: ${tableName} with explicit schema`);
      const schema = this.buildMemorySchema();
      const dummyData = [
        {
          id: "00000000-0000-0000-0000-000000000000",
          content: " ",
          embedding: Array(1024).fill(0),
          score: 0,
          tags: ["x"],
          createdAt: BigInt(0),
          updatedAt: BigInt(0),
          sourceFragments: ["x"],
        },
      ];
      const table = await this.createTableWithSchema(tableName, schema, dummyData);
      this.tables.set(tableName, table);
      console.log(`[LanceDB] Table ${tableName} created with explicit schema`);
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
    } catch {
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
      const table = await this.createTableWithSchema(tableName, archiveSchema, dummyData);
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
    } catch {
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
   * 初始化会话摘要表
   */
  private async initSessionSummariesTable(): Promise<void> {
    const tableName = "session_summaries";

    try {
      this.tables.set(tableName, await this.conn!.openTable(tableName));
      console.log(`[LanceDB] Opened existing table: ${tableName}`);
    } catch {
      console.log(`[LanceDB] Creating table: ${tableName}`);
      const summarySchema = new Schema([
        new Field("id", new Utf8(), false),
        new Field("content", new Utf8(), false),
        new Field("embedding", new FixedSizeList(1024, new Field("item", new Float32(), false)), false),
        new Field("sessionId", new Utf8(), false),
        new Field("messageCount", new Int64(), false),
        new Field("durationSecs", new Int64(), false),
        new Field("startAt", new Int64(), false),
        new Field("endAt", new Int64(), false),
        new Field("topics", new List(new Field("item", new Utf8(), true)), false),
        new Field("isImportant", new Bool(), false),
        new Field("createdAt", new Int64(), false),
      ]);
      const dummyData = [
        {
          id: "00000000-0000-0000-0000-000000000000",
          content: " ",
          embedding: Array(1024).fill(0),
          sessionId: " ",
          messageCount: BigInt(0),
          durationSecs: BigInt(0),
          startAt: BigInt(0),
          endAt: BigInt(0),
          topics: ["x"],
          isImportant: false,
          createdAt: BigInt(0),
        },
      ];
      const table = await this.createTableWithSchema(tableName, summarySchema, dummyData);
      this.tables.set(tableName, table);
      console.log(`[LanceDB] Table ${tableName} created with explicit schema`);
    }

    await this.createVectorIndex(tableName, "embedding");
  }

  /**
   * 通用：打开任意表
   */
  async openTable(tableName: string): Promise<Table> {
    if (!this.conn) throw new Error("Not connected");
    return await this.conn.openTable(tableName);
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
    if (!this.conn) throw new Error("Not connected");
    return await this.conn.openTable("refined_memory");
  }

  /**
   * 获取归档表
   */
  async getArchiveTable(): Promise<Table> {
    if (!this.conn) throw new Error("Not connected");
    return await this.conn.openTable("archived_memory");
  }

  /**
   * 获取信号表
   */
  async getSignalsTable(): Promise<Table> {
    if (!this.conn) throw new Error("Not connected");
    return await this.conn.openTable("fragment_signals");
  }

  /**
   * 获取会话摘要表
   */
  async getSessionSummariesTable(): Promise<Table> {
    if (!this.conn) throw new Error("Not connected");
    return await this.conn.openTable("session_summaries");
  }

  /**
   * 为指定表创建向量索引
   */
  async createVectorIndex(tableName: string, column: string = "embedding"): Promise<void> {
    const table = this.tables.get(tableName);
    if (!table) {
      console.log(`[LanceDB] createVectorIndex: table ${tableName} not found, skipping`);
      return;
    }

    try {
      await (table as any).createIndex(column, { numPartitions: 100 });
      console.log(`[LanceDB] Vector index created on ${tableName}.${column}`);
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
    } catch {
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
      const arrowTable = makeArrowTable(dummyData, { schema });
      const table = await this.conn!.createTable(tableName, arrowTable);
      await table.delete("id = '00000000-0000-0000-0000-000000000000'");
      this.tables.set(tableName, table);
      console.log(`[LanceDB] Table ${tableName} created with explicit schema`);
    }
  }

  /**
   * 关闭数据库连接
   */
  async close(): Promise<void> {
    if (this.conn) {
      this.conn = null;
      this.tables.clear();
      console.log("[LanceDB] Connection closed");
    }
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
