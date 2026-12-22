/**
 * FragmentSignalStore（召回信号表）集成测试
 *
 * 临时 LanceDB 库，不碰真实库。注意 Int64 列 retrievedAt 运行时是 BigInt，
 * 断言里统一用 Number() 比较。
 *
 * 已知 bug（真实库实测，见下）：fragment_signals 的列名是 camelCase，
 * 而 SQL where 里写的是不加双引号的 fragmentId，DataFusion 会当成 fragmentid
 * 并报 "No field named fragmentid"；这些方法用 catch 吞掉错误，于是
 * getRecallCount/getUniqueQueryCount/getSignalsByFragment 永远返回 0/0/[]。
 * 本文件同时用伪表验证这些方法「拿到行之后」的聚合逻辑。
 */
import { FragmentSignalStore } from "../../src/data/fragment-signals";
import type { LanceDBClient } from "../../src/data/lancedb";
import { makeTestDb, type TestDb } from "../helpers";

jest.setTimeout(60000);

describe("FragmentSignalStore - Integration", () => {
  let t: TestDb;
  let store: FragmentSignalStore;

  beforeAll(async () => {
    t = await makeTestDb();
    store = new FragmentSignalStore(t.db);
  });

  afterAll(async () => {
    await t.cleanup();
  });

  beforeEach(async () => {
    const table = await t.db.getSignalsTable();
    await table.delete("true");
  });

  /** 直接读原始行（绕过 store 里带 camelCase 过滤条件的查询） */
  const rawRows = async (): Promise<any[]> => {
    const table: any = await t.db.getSignalsTable();
    return table.query().where("1=1").toArray();
  };

  it("add() 写入一条信号并返回 uuid，原始行字段正确", async () => {
    const id = await store.add({
      fragmentId: "frag-1",
      query: "如何部署到生产环境",
      relevanceScore: 0.5,
      sessionKey: "sess-1",
    });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    const rows = await rawRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id,
      fragmentId: "frag-1",
      query: "如何部署到生产环境",
      sessionKey: "sess-1",
    });
    expect(rows[0].relevanceScore).toBeCloseTo(0.5);
    expect(rows[0].queryHash).toEqual(expect.any(String));
    expect(Number(rows[0].retrievedAt)).toBeGreaterThan(0);
  });

  it("add() 缺省 sessionKey 为 unknown，超长 query 截断到 500 字符", async () => {
    await store.add({ fragmentId: "frag-2", query: "x".repeat(600), relevanceScore: 0.3 });

    const [row] = await rawRows();
    expect(row.sessionKey).toBe("unknown");
    expect(row.query).toHaveLength(500);
  });

  it("add() 相同 query 得到相同 queryHash", async () => {
    await store.add({ fragmentId: "frag-3", query: "同一个问题", relevanceScore: 0.4 });
    await store.add({ fragmentId: "frag-3", query: "同一个问题", relevanceScore: 0.4 });
    await store.add({ fragmentId: "frag-3", query: "另一个问题", relevanceScore: 0.6 });

    const rows = await rawRows();
    expect(rows).toHaveLength(3);
    expect(rows[0].queryHash).toBe(rows[1].queryHash);
    expect(rows[0].queryHash).not.toBe(rows[2].queryHash);
  });

  it("addBatch() 空数组不写入任何行", async () => {
    await store.addBatch([]);
    expect(await rawRows()).toHaveLength(0);
  });

  it("addBatch() 一次写入多条，retrievedAt 相同", async () => {
    await store.addBatch([
      { fragmentId: "frag-4", query: "q1", relevanceScore: 0.2 },
      { fragmentId: "frag-4", query: "q2", relevanceScore: 0.8, sessionKey: "sess-9" },
      { fragmentId: "frag-5", query: "q1", relevanceScore: 0.5 },
    ]);

    const rows = await rawRows();
    expect(rows).toHaveLength(3);
    expect(Number(rows[0].retrievedAt)).toBe(Number(rows[1].retrievedAt));
    expect(rows.map(r => r.sessionKey).sort()).toEqual(["sess-9", "unknown", "unknown"]);
  });

  it("有信号时 getSignalsByFragment/getRecallCount/getUniqueQueryCount 正常返回", async () => {
    await store.add({ fragmentId: "frag-6", query: "q", relevanceScore: 0.5 });
    expect(await rawRows()).toHaveLength(1); // 行确实写进去了

    // 修复前：where("fragmentId = ...") 列名未加引号 → 查询报错被 catch 吞掉，永远返回空
    const signals = await store.getSignalsByFragment("frag-6");
    expect(signals).toHaveLength(1);
    expect(signals[0].fragmentId).toBe("frag-6");
    expect(await store.getRecallCount("frag-6")).toBe(1);
    expect(await store.getUniqueQueryCount("frag-6")).toBe(1);

    const stats = await store.getSignalStats("frag-6");
    expect(stats.recallCount).toBe(1);
    expect(stats.uniqueQueries).toBe(1);
    expect(stats.avgRelevance).toBeCloseTo(0.5);
    expect(stats.lastRecalledAt).toEqual(expect.any(Number));
  });

  it("getAllSignalStats() 按 fragment 聚合召回次数、唯一查询、平均相关度与最近时间", async () => {
    await store.add({ fragmentId: "frag-7", query: "a", relevanceScore: 0.5 });
    await store.add({ fragmentId: "frag-7", query: "a", relevanceScore: 0.5 });
    await store.add({ fragmentId: "frag-7", query: "b", relevanceScore: 1.0 });
    await store.add({ fragmentId: "frag-8", query: "c", relevanceScore: 0.1 });

    const all = await store.getAllSignalStats();
    const s7 = all.get("frag-7")!;
    expect(s7.recallCount).toBe(3);
    expect(s7.uniqueQueries).toBe(2);
    expect(s7.avgRelevance).toBeCloseTo((0.5 + 0.5 + 1.0) / 3);
    expect(Number(s7.lastRecalledAt)).toBeGreaterThan(0); // Int64 → BigInt

    const s8 = all.get("frag-8")!;
    expect(s8.recallCount).toBe(1);
    expect(s8.avgRelevance).toBeCloseTo(0.1);
  });

  it("getSignalStatsBatch() 为每个请求的 id 返回统计，未知 id 返回默认值", async () => {
    await store.add({ fragmentId: "frag-9", query: "q", relevanceScore: 0.5 });

    const batch = await store.getSignalStatsBatch(["frag-9", "unknown-id"]);
    expect(batch.size).toBe(2);
    // 这个方法走 getAllSignalStats（where "1=1"），不受上面的列名 bug 影响
    expect(batch.get("frag-9")!.recallCount).toBe(1);
    expect(batch.get("frag-9")!.avgRelevance).toBeCloseTo(0.5);
    expect(Number(batch.get("frag-9")!.lastRecalledAt)).toBeGreaterThan(0);
    expect(batch.get("unknown-id")).toEqual({
      recallCount: 0,
      uniqueQueries: 0,
      avgRelevance: 0,
      lastRecalledAt: null,
    });
  });

  it("信号表不可用时各方法降级：add 不抛错，查询返回 0/[]/空 Map", async () => {
    const brokenDb = {
      getSignalsTable: async () => { throw new Error("signals table unavailable"); },
    } as unknown as LanceDBClient;
    const broken = new FragmentSignalStore(brokenDb);
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        broken.add({ fragmentId: "f", query: "q", relevanceScore: 0.5 })
      ).resolves.toEqual(expect.any(String));
      await expect(
        broken.addBatch([{ fragmentId: "f", query: "q", relevanceScore: 0.5 }])
      ).resolves.toBeUndefined();

      expect(await broken.getRecallCount("f")).toBe(0);
      expect(await broken.getUniqueQueryCount("f")).toBe(0);
      expect(await broken.getSignalsByFragment("f")).toEqual([]);
      expect((await broken.getAllSignalStats()).size).toBe(0);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("FragmentSignalStore - 信号保留清理", () => {
  it("deleteOlderThan 按截止时间删除并返回条数", async () => {
    const deletes: string[] = [];
    let remaining = 4;
    const table = {
      countRows: async (_where?: string) => remaining,
      delete: async (where: string) => { deletes.push(where); remaining = 0; },
    };
    const db = { getSignalsTable: async () => table } as unknown as LanceDBClient;
    const store = new FragmentSignalStore(db);

    const before = Date.now();
    expect(await store.deleteOlderThan(180)).toBe(4);
    expect(deletes).toHaveLength(1);

    const cutoff = Number(deletes[0].match(/retrievedAt < (\d+)/)![1]);
    const expected = before - 180 * 24 * 60 * 60 * 1000;
    expect(Math.abs(cutoff - expected)).toBeLessThan(5000);
  });

  it("没有过期数据时不发 delete", async () => {
    const del = jest.fn();
    const table = { countRows: async () => 0, delete: del };
    const db = { getSignalsTable: async () => table } as unknown as LanceDBClient;
    const store = new FragmentSignalStore(db);

    expect(await store.deleteOlderThan(180)).toBe(0);
    expect(del).not.toHaveBeenCalled();
  });
});

describe("FragmentSignalStore - 聚合逻辑（伪表返回普通 number 行）", () => {
  /** 只实现查询链路的假表：where 条件被忽略，直接返回给定行 */
  const fakeDb = (rows: any[]): LanceDBClient => {
    const afterWhere = () => ({
      select: () => ({ toArray: async () => rows }),
      toArray: async () => rows,
    });
    const table = {
      countRows: async () => rows.length,
      query: () => ({ where: () => afterWhere() }),
    };
    return { getSignalsTable: async () => table } as unknown as LanceDBClient;
  };

  const rows = [
    { queryHash: "a", relevanceScore: 0.5, retrievedAt: 1000 },
    { queryHash: "a", relevanceScore: 1.0, retrievedAt: 3000 },
    { queryHash: "b", relevanceScore: 0.0, retrievedAt: 2000 },
  ];

  it("getRecallCount/getUniqueQueryCount/getSignalsByFragment 基于查询结果统计", async () => {
    const store = new FragmentSignalStore(fakeDb(rows));
    expect(await store.getRecallCount("f")).toBe(3);
    expect(await store.getUniqueQueryCount("f")).toBe(2);
    expect(await store.getSignalsByFragment("f")).toHaveLength(3);
  });

  it("getSignalStats 汇总次数、唯一查询、平均相关度与最近召回时间", async () => {
    const store = new FragmentSignalStore(fakeDb(rows));
    expect(await store.getSignalStats("f")).toEqual({
      recallCount: 3,
      uniqueQueries: 2,
      avgRelevance: expect.closeTo((0.5 + 1.0 + 0.0) / 3),
      lastRecalledAt: 3000,
    });
  });

  it("getSignalStats 无行时返回默认值", async () => {
    const store = new FragmentSignalStore(fakeDb([]));
    expect(await store.getSignalStats("f")).toEqual({
      recallCount: 0,
      uniqueQueries: 0,
      avgRelevance: 0,
      lastRecalledAt: null,
    });
  });
});
