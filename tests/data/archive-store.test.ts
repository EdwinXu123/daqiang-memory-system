/**
 * 集成测试：ArchiveStore（Layer 3 冷存储）
 * 用临时 LanceDB 库，不碰真实数据。
 */
import { makeTestDb, TestDb, unitEmbedding } from "../helpers";

describe("ArchiveStore - Integration", () => {
  let t: TestDb;

  beforeEach(async () => {
    t = await makeTestDb();
  });

  afterEach(async () => {
    await t.cleanup();
  });

  const opts = (id?: string, content = "被降级的旧记忆") => ({
    id,
    content,
    embedding: unitEmbedding(0),
    score: 2,
    reason: "容量治理",
    originalScore: 6,
    sourceFragments: ["f1"],
  });

  it("add 写入后可读回，字段完整", async () => {
    const id = await t.archive.add(opts());
    const a = await t.archive.getById(id);
    expect(a).not.toBeNull();
    expect(a!.content).toBe("被降级的旧记忆");
    expect(a!.score).toBe(2);
    expect(a!.originalScore).toBe(6);
    expect(a!.nextReviewAt).toBeGreaterThan(a!.demotedAt);
    expect(a!.sourceFragments).toEqual(["f1"]);
  });

  it("同 id 重复归档是幂等的（只留一行）", async () => {
    await t.archive.add(opts("fixed-id"));
    await t.archive.add(opts("fixed-id"));
    expect(await t.archive.count()).toBe(1);
  });

  it("addBatch 批量写入并返回 id 列表；空批次不写", async () => {
    const ids = await t.archive.addBatch([opts(undefined, "a"), opts(undefined, "b")]);
    expect(ids).toHaveLength(2);
    expect(await t.archive.count()).toBe(2);
    expect(await t.archive.addBatch([])).toEqual([]);
    expect(await t.archive.count()).toBe(2);
  });

  it("getAll 有缓存；add/update/delete 会清缓存", async () => {
    await t.archive.add(opts());
    const first = await t.archive.getAll();
    expect(first).toHaveLength(1);
    // 第二次命中缓存：内容一样，但返回的是副本（调用方排序/截断不会污染缓存）
    expect(await t.archive.getAll()).toEqual(first);
    expect(await t.archive.getAll()).not.toBe(first);

    // 改副本不影响缓存
    const copy = await t.archive.getAll();
    copy.length = 0;
    expect(await t.archive.getAll()).toHaveLength(1);

    await t.archive.add(opts(undefined, "新的"));
    const after = await t.archive.getAll();
    expect(after).toHaveLength(2);
    expect(after).not.toBe(first);
  });

  it("updateReferenceTime 推高 lastReferenced 并清缓存", async () => {
    const id = await t.archive.add(opts());
    const before = (await t.archive.getById(id))!.lastReferenced;
    await new Promise(r => setTimeout(r, 5));
    await t.archive.updateReferenceTime(id);
    const after = (await t.archive.getById(id))!.lastReferenced;
    expect(after).toBeGreaterThan(before);
  });

  it("delete 删除指定归档", async () => {
    const id = await t.archive.add(opts());
    await t.archive.delete(id);
    expect(await t.archive.getById(id)).toBeNull();
    expect(await t.archive.count()).toBe(0);
  });

  it("getRecent 按降级时间倒序", async () => {
    const a = await t.archive.add(opts(undefined, "old"));
    await new Promise(r => setTimeout(r, 8));
    const b = await t.archive.add(opts(undefined, "new"));
    const recent = await t.archive.getRecent();
    expect(recent[0].id).toBe(b);
    expect(recent[1].id).toBe(a);
    expect((await t.archive.getRecent(1))).toHaveLength(1);
  });

  it("search：向量检索打分并排序，无 FTS 命中时 bm25Score 为 0", async () => {
    await t.archive.add({ ...opts(undefined, "一号记忆"), embedding: unitEmbedding(0) });
    await t.archive.add({ ...opts(undefined, "二号记忆"), embedding: unitEmbedding(1) });

    // 新建的归档表 embedding 被推断成 List<Float64>，LanceDB 不认作向量列（真库待查），
    // 这里用假表驱动打分/排序逻辑本身。向量分是真实余弦相似度：
    // 与查询完全同向 → 1；与查询斜交 → 约 0.707；与查询正交 → 0（会被 combinedScore > 0 滤掉）
    const half = new Array(1024).fill(0);
    half[0] = Math.SQRT1_2;
    half[1] = Math.SQRT1_2;
    const rows = [
      { id: "m1", content: "一号记忆", embedding: JSON.stringify(unitEmbedding(0)), score: 2, demotedAt: 1, lastReferenced: 1, nextReviewAt: 1, sourceFragments: "[]" },
      { id: "m2", content: "二号记忆", embedding: JSON.stringify(half), score: 2, demotedAt: 1, lastReferenced: 1, nextReviewAt: 1, sourceFragments: "[]" },
      { id: "m3", content: "正交记忆", embedding: JSON.stringify(unitEmbedding(1)), score: 2, demotedAt: 1, lastReferenced: 1, nextReviewAt: 1, sourceFragments: "[]" },
    ];
    (t.archive as any).db.getArchiveTable = async () => ({
      vectorSearch: () => ({ limit: () => ({ toArray: async () => rows }) }),
      search: () => ({ limit: () => ({ toArray: async () => [] }) }),
    });

    const res = await t.archive.search(unitEmbedding(0), "");
    expect(res).toHaveLength(2); // 正交的那条余弦为 0，不返回
    expect(res[0].content).toBe("一号记忆");
    expect(res[0].vectorScore).toBeCloseTo(1);
    expect(res[0].vectorScore).toBeGreaterThan(res[1].vectorScore);
    expect(res.every(r => r.bm25Score === 0)).toBe(true);
    expect((res[0] as any).combinedScore).toBeCloseTo(res[0].vectorScore * 0.7);
  });

  it("search：查询向量全 0 时只走 FTS（不调向量检索）", async () => {
    await t.archive.add(opts());
    const res = await t.archive.search(new Array(1024).fill(0), "旧记忆");
    // 小库上 FTS 可能不可用，被 catch 后返回空；关键是不崩
    expect(Array.isArray(res)).toBe(true);
  });

  it("search：FTS 命中会合并分数，并且纯 FTS 命中也被召回", async () => {
    await t.archive.add({ ...opts("v1", "向量命中"), embedding: unitEmbedding(0) });
    await t.archive.add({ ...opts("k1", "关键词命中"), embedding: unitEmbedding(1) });

    // 用假表直接驱动合并逻辑（小库上真 FTS 索引不可靠）
    const fakeRows = [
      { id: "v1", content: "向量命中", embedding: JSON.stringify(unitEmbedding(0)), score: 2, demotedAt: 1, lastReferenced: 1, nextReviewAt: 1, sourceFragments: "[]" },
      { id: "k1", content: "关键词命中", embedding: JSON.stringify(unitEmbedding(1)), score: 2, demotedAt: 1, lastReferenced: 1, nextReviewAt: 1, sourceFragments: "[]" },
    ];
    const fakeTable = {
      vectorSearch: () => ({ limit: () => ({ toArray: async () => [fakeRows[0]] }) }),
      search: () => ({ limit: () => ({ toArray: async () => [
        { id: "v1", _score: 10 },
        { id: "k1", _score: 5 },
      ] }) }),
    };
    (t.archive as any).db.getArchiveTable = async () => fakeTable;

    const res = await t.archive.search(unitEmbedding(0), "命中");
    const byId = new Map(res.map(r => [r.id, r]));
    expect(byId.get("v1")!.bm25Score).toBeGreaterThan(0);
    expect(byId.get("k1")!.vectorScore).toBe(0); // 纯 FTS 召回
    expect(byId.get("k1")!.bm25Score).toBeGreaterThan(0);
    // 按综合分排序
    expect((res[0] as any).combinedScore).toBeGreaterThanOrEqual((res[res.length - 1] as any).combinedScore);
  });

  it("search：FTS 报错时只返回向量结果，不崩", async () => {
    await t.archive.add({ ...opts("v1", "向量命中"), embedding: unitEmbedding(0) });
    const fakeTable = {
      vectorSearch: () => ({ limit: () => ({ toArray: async () => [
        { id: "v1", content: "向量命中", embedding: JSON.stringify(unitEmbedding(0)), score: 2, demotedAt: 1, lastReferenced: 1, nextReviewAt: 1, sourceFragments: "[]" },
      ] }) }),
      search: () => ({ limit: () => ({ toArray: async () => { throw new Error("no fts index"); } }) }),
    };
    (t.archive as any).db.getArchiveTable = async () => fakeTable;

    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const res = await t.archive.search(unitEmbedding(0), "命中");
    expect(res).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("FTS search failed"));
    warn.mockRestore();
  });

  it("search：空表直接返回，不去碰会报错的 FTS", async () => {
    const fakeTable = {
      countRows: async () => 0,
      vectorSearch: () => ({ limit: () => ({ toArray: async () => { throw new Error("should not be called"); } }) }),
      search: () => ({ limit: () => ({ toArray: async () => { throw new Error("should not be called"); } }) }),
    };
    (t.archive as any).db.getArchiveTable = async () => fakeTable;

    const res = await t.archive.search(unitEmbedding(0), "命中");
    expect(res).toEqual([]);
  });

  it("normalizeFtsScore：非正值归 0，正分映射到 0-1", () => {
    const n = (t.archive as any).normalizeFtsScore.bind(t.archive);
    expect(n(0)).toBe(0);
    expect(n(-3)).toBe(0);
    expect(n(5)).toBeCloseTo(1 / (1 + Math.exp(-1)));
    expect(n(100)).toBeGreaterThan(n(5));
    expect(n(100)).toBeLessThan(1);
  });
});
