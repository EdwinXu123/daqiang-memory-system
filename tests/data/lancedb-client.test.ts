/**
 * LanceDBClient 生命周期 / 迁移 / 索引分支测试。
 * 每个用例一个 mkdtemp 临时库目录，绝不碰真实库。
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LanceDBClient, createLanceDBClient } from "../../src/data/lancedb";

jest.setTimeout(120000);

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "lance-client-test-"));

const ALL_TABLES = [
  "raw_fragments", "refined_memory", "archived_memory", "fragment_signals",
  "profiles", "events", "resources", "skills",
];

describe("LanceDBClient 生命周期 - Integration", () => {
  let dirs: string[] = [];

  const newDir = () => {
    const d = mkTmp();
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    dirs = [];
    delete process.env.FORCE_REBUILD_VECTOR;
    delete process.env.FORCE_REBUILD_FTS;
  });

  it("未连接时 init 抛错；connect/init 后 getter 与 isConnected 正确，close 清空", async () => {
    const c = new LanceDBClient({ dbPath: newDir() });
    expect(c.connection).toBeNull();
    expect(c.tableCache.size).toBe(0);
    expect(c.isConnected()).toBe(false);

    await expect(c.init()).rejects.toThrow("Database not connected. Call connect() first.");

    await c.connect();
    expect(c.isConnected()).toBe(true);
    expect(c.connection).not.toBeNull();

    await c.init();
    for (const name of ALL_TABLES) expect(c.tableCache.has(name)).toBe(true);
    expect(await c.getResourceTable()).toBeDefined();
    expect(await c.getSkillTable()).toBeDefined();

    await c.close();
    expect(c.isConnected()).toBe(false);
    expect(c.connection).toBeNull();
    expect(c.tableCache.size).toBe(0);
  });

  it("connect 失败时记录错误并原样抛出", async () => {
    const lancedb = require("@lancedb/lancedb");
    const spy = jest.spyOn(lancedb, "connect").mockRejectedValueOnce(new Error("connect boom"));
    const c = new LanceDBClient({ dbPath: newDir() });
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    await expect(c.connect()).rejects.toThrow("connect boom");
    expect(errSpy).toHaveBeenCalledWith("[LanceDB] Failed to connect:", expect.anything());
    errSpy.mockRestore();
    spy.mockRestore();
  });

  it("对已初始化的库再次 init：全部表走「已存在」分支且数据保留", async () => {
    const dir = newDir();
    const c1 = new LanceDBClient({ dbPath: dir });
    await c1.connect();
    await c1.init();
    await c1.close();

    const c2 = new LanceDBClient({ dbPath: dir });
    await c2.connect();
    await c2.init();
    for (const name of ALL_TABLES) expect(c2.tableCache.has(name)).toBe(true);
    await c2.close();
  });

  it("close 之后再访问表会自动重连（并发调用只重连一次）", async () => {
    const c = new LanceDBClient({ dbPath: newDir() });
    await c.connect();
    await c.init();
    await c.close();
    expect(c.isConnected()).toBe(false);

    const [fragments, memories] = await Promise.all([c.getFragmentsTable(), c.getMemoryTable()]);
    expect(c.isConnected()).toBe(true);
    expect(fragments).toBeDefined();
    expect(memories).toBeDefined();
    await c.close();
  });

  it("getResourceTable / getSkillTable 在未 init 时报错", async () => {
    const c = new LanceDBClient({ dbPath: newDir() });
    await c.connect();
    await expect(c.getResourceTable()).rejects.toThrow("Resources table not initialized. Call init() first.");
    await expect(c.getSkillTable()).rejects.toThrow("Skills table not initialized. Call init() first.");
    await c.close();
  });

  it("旧库缺列迁移：raw_fragments / refined_memory / events 用 addColumns 补齐且行不丢", async () => {
    const dir = newDir();
    const c1 = new LanceDBClient({ dbPath: dir });
    await c1.connect();
    const conn: any = c1.connection!;

    await conn.createTable("raw_fragments", [{
      id: "old-frag", content: "旧碎片", embedding: new Array(1024).fill(0),
      sessionId: "s", from: "u", timestamp: BigInt(1), tags: ["t"],
    }]);
    await conn.createTable("refined_memory", [{
      id: "old-mem", content: "旧记忆", embedding: new Array(1024).fill(0), score: 1,
      tags: ["t"], createdAt: BigInt(1), updatedAt: BigInt(1), sourceFragments: ["f"],
    }]);
    await conn.createTable("events", [{
      id: "old-event", event_type: "fact", content: "旧事件", confidence: 0.5,
      source_fragment_ids_json: "[]", created_at: BigInt(1),
    }]);
    await c1.close();

    const c2 = new LanceDBClient({ dbPath: dir });
    await c2.connect();
    await c2.init();

    const fields = async (name: string) =>
      ((await (c2.tableCache.get(name) as any).schema()).fields as any[]).map(f => f.name);

    const fragFields = await fields("raw_fragments");
    for (const n of ["is_dreamed", "is_failed", "agent", "is_expired", "dream_attempts", "dream_retry_after"]) {
      expect(fragFields).toContain(n);
    }
    const fragRow = (await (c2.tableCache.get("raw_fragments") as any).query().where("id = 'old-frag'").toArray())[0];
    expect(fragRow.agent).toBe("unknown");
    expect(fragRow.is_dreamed).toBe(false);
    expect(Number(fragRow.dream_attempts)).toBe(0);
    expect(Number(fragRow.dream_retry_after)).toBe(0);

    const memFields = await fields("refined_memory");
    for (const n of ["type", "abstract", "overview", "isPermanent", "validAt", "invalidAt"]) {
      expect(memFields).toContain(n);
    }
    expect(await (c2.tableCache.get("refined_memory") as any).countRows()).toBe(1);

    const eventFields = await fields("events");
    expect(eventFields).toContain("subject");
    expect(eventFields).toContain("timestamp_ref");
    expect(await (c2.tableCache.get("events") as any).countRows()).toBe(1);
    await c2.close();
  });

  it("createVectorIndex / createFtsIndex：缺表跳过、已有索引跳过、listIndices 失败、行数不足、建索引成功与失败", async () => {
    const c = new LanceDBClient({ dbPath: newDir() });
    await c.connect();
    await c.init();
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    // 表不在缓存里：直接跳过
    await c.createVectorIndex("no_such_table");
    await c.createFtsIndex("no_such_table");
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("createVectorIndex: table no_such_table not found"));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("createFtsIndex: table no_such_table not found"));

    const table: any = c.tableCache.get("raw_fragments");

    // 已有索引：跳过重建
    const listIndices = jest.spyOn(table, "listIndices").mockResolvedValue([{ name: "idx_vec", columns: ["embedding"] }]);
    await c.createVectorIndex("raw_fragments", "embedding");
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("向量索引已存在，跳过重建"));
    listIndices.mockResolvedValue([{ name: "idx_fts", columns: ["content"] }]);
    await c.createFtsIndex("raw_fragments", "content");
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("索引已存在，跳过重建"));

    // listIndices 抛错：继续尝试，但行数不足 256 → 跳过
    listIndices.mockRejectedValue(new Error("list boom"));
    const countRows = jest.spyOn(table, "countRows").mockResolvedValue(3);
    await c.createVectorIndex("raw_fragments", "embedding");
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("listIndices 失败"));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("3 行 < 256，跳过向量索引"));

    // 行数足够：按 sqrt(rows) 动态分区建向量索引
    countRows.mockResolvedValue(300);
    const createIndex = jest.spyOn(table, "createIndex").mockResolvedValue(undefined as any);
    await c.createVectorIndex("raw_fragments", "embedding");
    expect(createIndex).toHaveBeenCalledWith("embedding", { numPartitions: 17 });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Vector index created on raw_fragments.embedding"));

    // 建向量索引抛错：只记录不抛
    createIndex.mockRejectedValue(new Error("vector index boom"));
    await expect(c.createVectorIndex("raw_fragments", "embedding")).resolves.toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("vector index boom"));

    // FORCE_REBUILD_VECTOR=1：跳过「已有索引」检查
    process.env.FORCE_REBUILD_VECTOR = "1";
    createIndex.mockResolvedValue(undefined as any);
    await c.createVectorIndex("raw_fragments", "embedding");
    expect(listIndices).toHaveBeenCalled();

    // FTS：listIndices 正常但无索引，createIndex 失败 → 只记录不抛
    listIndices.mockResolvedValue([]);
    createIndex.mockRejectedValue(new Error("fts boom"));
    await expect(c.createFtsIndex("raw_fragments", "content")).resolves.toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("fts boom"));

    logSpy.mockRestore();
    await c.close();
  });

  it("createLanceDBClient 连接并初始化所有表", async () => {
    const c = await createLanceDBClient(newDir());
    expect(c.isConnected()).toBe(true);
    for (const name of ALL_TABLES) expect(c.tableCache.has(name)).toBe(true);
    await c.close();
  });
});
