/**
 * FragmentStore 核心路径集成测试：addBatch / 批量读 / 搜索 / TTL 过期清理 / 缓存。
 * 全部跑在临时 LanceDB 库上（makeTestDb），不碰真实库。
 */
import { makeTestDb, unitEmbedding, type TestDb } from "../helpers";
import { FragmentStore } from "../../src/data/fragments";
import type { LanceDBClient } from "../../src/data/lancedb";

jest.setTimeout(60000);

const opts = (content: string, over: Record<string, unknown> = {}) => ({
  content,
  embedding: unitEmbedding(0),
  sessionId: "s1",
  from: "user",
  tags: [] as string[],
  ...over,
});

describe("FragmentStore 核心路径 - Integration", () => {
  let t: TestDb;

  beforeEach(async () => {
    t = await makeTestDb();
  });

  afterEach(async () => {
    delete process.env.DREAM_RETRY_MAX_ATTEMPTS;
    await t.cleanup();
  });

  it("addBatch 批量写入并返回 id 列表；空批次不写", async () => {
    const ids = await t.fragments.addBatch([
      opts("批量一", { embedding: unitEmbedding(1) }),
      opts("批量二", { embedding: [] }),
      opts("批量三"),
    ]);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(await t.fragments.count()).toBe(3);

    expect(await t.fragments.addBatch([])).toEqual([]);
    expect(await t.fragments.count()).toBe(3);

    const f = await t.fragments.getById(ids[0]);
    expect(f!.content).toBe("批量一");
  });

  it("getBySessionId 按会话过滤", async () => {
    await t.fragments.add(opts("会话一 A", { sessionId: "sess-a" }));
    await t.fragments.add(opts("会话一 B", { sessionId: "sess-a" }));
    await t.fragments.add(opts("会话二", { sessionId: "sess-b" }));
    const rows = await t.fragments.getBySessionId("sess-a");
    expect(rows).toHaveLength(2);
    expect(rows.every(r => r.sessionId === "sess-a")).toBe(true);
    expect(await t.fragments.getBySessionId("sess-none")).toEqual([]);
  });

  it("getAllIds 返回全部 id 集合", async () => {
    const a = await t.fragments.add(opts("id 集合 A"));
    const b = await t.fragments.add(opts("id 集合 B"));
    const ids = await t.fragments.getAllIds();
    expect(ids).toEqual(new Set([a, b]));
  });

  it("getFailedCount 只数永久失败的碎片", async () => {
    process.env.DREAM_RETRY_MAX_ATTEMPTS = "1";
    const bad = await t.fragments.add(opts("失败到上限"));
    const ok = await t.fragments.add(opts("正常碎片"));
    await t.fragments.markFailed([bad]);

    expect(await t.fragments.getFailedCount()).toBe(1);
    expect((await t.fragments.getById(bad))!.isFailed).toBe(true);
    expect((await t.fragments.getById(ok))!.isFailed).toBe(false);
  });

  it("getAll 命中缓存（同一引用），add 之后缓存失效", async () => {
    await t.fragments.add(opts("缓存一"));
    const first = await t.fragments.getAll();
    expect(first).toHaveLength(1);
    expect(await t.fragments.getAll()).toBe(first);

    await t.fragments.add(opts("缓存二"));
    const after = await t.fragments.getAll();
    expect(after).toHaveLength(2);
    expect(after).not.toBe(first);
  });

  it("searchByKeywords：空关键词返回空；按命中数、引用、时间排序；limit 生效", async () => {
    await t.fragments.add(opts("alpha beta", { timestamp: 1000 }));
    await t.fragments.add(opts("alpha only", { timestamp: 2000 }));
    await t.fragments.add(opts("> alpha quoted", { timestamp: 500 }));
    await t.fragments.add(opts("alpha later", { timestamp: 3000 }));
    await t.fragments.add(opts("gamma", { timestamp: 4000 }));

    expect(await t.fragments.searchByKeywords([])).toEqual([]);

    const res = await t.fragments.searchByKeywords(["alpha", "beta"]);
    expect(res[0].content).toBe("alpha beta"); // 命中两个关键词最多
    expect(res.every(r => r.content.includes("alpha"))).toBe(true);

    // 单关键词：带引号的优先，其次按 timestamp 倒序
    const one = await t.fragments.searchByKeywords(["alpha"]);
    expect(one.map(r => r.content)).toEqual([
      "> alpha quoted",
      "alpha later",
      "alpha only",
      "alpha beta",
    ]);

    expect(await t.fragments.searchByKeywords(["alpha"], 2)).toHaveLength(2);
  });

  it("searchByKeywords：关键词里的单引号被转义，不破坏 SQL", async () => {
    await t.fragments.add(opts("it's here"));
    await t.fragments.add(opts("other"));
    const res = await t.fragments.searchByKeywords(["it's"]);
    expect(res.map(r => r.content)).toEqual(["it's here"]);
  });

  it("search：向量检索可用时返回结果；底层报错时返回空并告警", async () => {
    const id = await t.fragments.add(opts("向量检索目标", { embedding: unitEmbedding(0) }));
    const res = await t.fragments.search(unitEmbedding(0), 5);
    expect(res.map(r => r.id)).toContain(id);

    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const broken = new FragmentStore({
      getFragmentsTable: async () => ({
        vectorSearch: () => ({ limit: () => ({ toArray: async () => { throw new Error("vector boom"); } }) }),
      }),
    } as unknown as LanceDBClient);
    expect(await broken.search(unitEmbedding(0))).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Vector search failed"));
    warn.mockRestore();
  });

  it("searchHybrid：空查询文本返回空；真实库上返回带分数的排序结果", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    await t.fragments.add(opts("hybrid alpha", { embedding: unitEmbedding(0) }));
    await t.fragments.add(opts("hybrid beta", { embedding: unitEmbedding(1) }));

    expect(await t.fragments.searchHybrid(unitEmbedding(0), "   ")).toEqual([]);

    const res = await t.fragments.searchHybrid(unitEmbedding(0), "hybrid", 5);
    expect(res.length).toBeGreaterThan(0);
    expect(res.length).toBeLessThanOrEqual(5);
    for (const r of res) {
      expect(r.vectorScore).toBeGreaterThanOrEqual(0);
      expect(r.bm25Score).toBeGreaterThanOrEqual(0);
      expect((r as any).combinedScore).toBeCloseTo(r.vectorScore * 0.7 + r.bm25Score * 0.3);
    }
    const scores = res.map(r => (r as any).combinedScore);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    warn.mockRestore();
  });

  it("searchHybrid：向量与 FTS 结果合并、同 id 只更新 bm25、纯 FTS 命中也被召回", async () => {
    const row = (id: string, content: string) => ({
      id, content, embedding: [0.1], sessionId: "s", from: "u", timestamp: 1,
      tags: [], is_dreamed: false, is_failed: false, agent: "a", is_expired: false,
      dream_attempts: 0, dream_retry_after: 0,
    });
    const fakeTable = {
      vectorSearch: () => ({ limit: () => ({ toArray: async () => [row("v1", "向量一"), row("v2", "向量二")] }) }),
      search: () => ({ limit: () => ({ toArray: async () => [row("v1", "向量一"), row("k1", "关键词一")] }) }),
    };
    const store = new FragmentStore({
      getFragmentsTable: async () => fakeTable,
    } as unknown as LanceDBClient);

    const res = await store.searchHybrid(unitEmbedding(0), "关键词", 10);
    const byId = new Map(res.map(r => [r.id, r]));
    expect(byId.get("v1")!.bm25Score).toBeGreaterThan(0); // 同 id 合并
    expect(byId.get("v2")!.bm25Score).toBe(0);
    expect(byId.get("k1")!.vectorScore).toBe(0); // 纯 FTS 召回
    expect(byId.get("k1")!.bm25Score).toBeGreaterThan(0);
  });

  it("getExpiredCandidates：只取已 dreamed、未过期、且超过 TTL 的碎片", async () => {
    const now = Date.now();
    const oldDreamed = await t.fragments.add(opts("老的已 dream", { timestamp: now - 5 * 86400_000 }));
    const oldUndreamed = await t.fragments.add(opts("老的未 dream", { timestamp: now - 5 * 86400_000 }));
    const recentDreamed = await t.fragments.add(opts("新的已 dream", { timestamp: now }));
    const expiredDreamed = await t.fragments.add(opts("老的已过期", { timestamp: now - 5 * 86400_000 }));
    await t.fragments.markDreamed([oldDreamed, recentDreamed, expiredDreamed]);
    await t.fragments.markExpired([expiredDreamed]);

    const candidates = await t.fragments.getExpiredCandidates(1);
    expect(candidates.map(c => c.id)).toEqual([oldDreamed]);
    expect(candidates.map(c => c.id)).not.toContain(oldUndreamed);
  });

  it("markExpired 标记过期并清空候选；空列表是 no-op", async () => {
    const id = await t.fragments.add(opts("要过期", { timestamp: Date.now() - 5 * 86400_000 }));
    await t.fragments.markDreamed([id]);
    expect((await t.fragments.getExpiredCandidates(1)).map(c => c.id)).toEqual([id]);

    await t.fragments.markExpired([]);
    await t.fragments.markExpired([id]);
    expect((await t.fragments.getById(id))!.isExpired).toBe(true);
    expect(await t.fragments.getExpiredCandidates(1)).toEqual([]);
  });

  it("deleteExpiredFragments：只物理删除过期且超过清理年龄的碎片", async () => {
    const old = await t.fragments.add(opts("过期且很老", { timestamp: Date.now() - 100 * 86400_000 }));
    const fresh = await t.fragments.add(opts("过期但还新", { timestamp: Date.now() - 86400_000 }));
    await t.fragments.markExpired([old, fresh]);

    expect(await t.fragments.deleteExpiredFragments(90)).toBe(1);
    expect(await t.fragments.getById(old)).toBeNull();
    expect(await t.fragments.getById(fresh)).not.toBeNull();

    // 没有符合条件的行时返回 0
    expect(await t.fragments.deleteExpiredFragments(90)).toBe(0);
  });

  it("markExpired / resetDreamTags：底层 update 失败时向上抛出，不吞错", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const store = new FragmentStore({
      getFragmentsTable: async () => ({
        update: async () => { throw new Error("update boom"); },
      }),
    } as unknown as LanceDBClient);

    await expect(store.markExpired(["a"])).rejects.toThrow("update boom");
    await expect(store.resetDreamTags(["a"])).rejects.toThrow("update boom");
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("markExpired batch update failed"),
      "update boom"
    );
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("resetDreamTags batch update failed"),
      "update boom"
    );
    errSpy.mockRestore();
  });
});
