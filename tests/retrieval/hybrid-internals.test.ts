/**
 * HybridRetrieval 内部方法单测：用假 store 驱动各分支。
 * 主路径集成测试见 hybrid-main-path.test.ts。
 */
import { HybridRetrieval } from "../../src/retrieval/hybrid";
import { unitEmbedding } from "../helpers";

function makeRows() {
  return [
    { id: "m1", content: "大哥 偏好 表格", embedding: JSON.stringify(unitEmbedding(0)), score: 5, tags: JSON.stringify(["偏好"]), createdAt: 1, updatedAt: 1, sourceFragments: "[]", type: "memory", invalidAt: 0 },
    { id: "m2", content: "大哥 偏好 简洁", embedding: JSON.stringify(unitEmbedding(1)), score: 6, tags: "[]", createdAt: 2, updatedAt: 2, sourceFragments: "[]", type: "resource", invalidAt: 0 },
    { id: "m3", content: "大哥 已失效 表格", embedding: JSON.stringify(unitEmbedding(2)), score: 3, tags: "[]", createdAt: 3, updatedAt: 3, sourceFragments: "[]", type: "memory", invalidAt: 123 },
  ];
}

function makeStores(overrides: Partial<any> = {}) {
  const rows = makeRows();
  const memoryStore: any = {
    getTable: async () => ({
      query: () => ({
        select: () => ({ toArray: async () => rows.map(r => ({ id: r.id, content: r.content })) }),
        where: (w: string) => ({ toArray: async () => rows.filter(r => w.includes(r.id)) }),
      }),
    }),
    search: async () => [],
    getById: async (id: string) => (id === "m1" ? rows[0] : null),
    ...(overrides.memoryStore ?? {}),
  };
  const archiveStore: any = { search: async () => [], updateReferenceTime: async () => {}, ...(overrides.archiveStore ?? {}) };
  const embeddingService: any = { embed: async () => unitEmbedding(0), ...(overrides.embeddingService ?? {}) };
  const memoryMDStore: any = {
    getMarkdownContent: async () =>
      [
        "# MEMORY",
        "## 🧠 记忆：mem-1",
        "**评分**: 8",
        "**标签**: a, b",
        "这是正文第一行",
        "第二行",
        "> 引用不收录",
        "- 列表不收录",
        "## 🧠 记忆：mem-2",
        "另一段正文",
        "---",
      ].join("\n"),
    ...(overrides.memoryMDStore ?? {}),
  };
  return { memoryStore, archiveStore, embeddingService, memoryMDStore };
}

function makeHybrid(overrides: Partial<any> = {}, bm25Config: any = {}, fragmentStore: any = null) {
  const s = makeStores(overrides);
  return new HybridRetrieval(s.memoryStore, s.archiveStore, s.embeddingService, s.memoryMDStore, fragmentStore, bm25Config);
}

describe("HybridRetrieval 内部方法", () => {
  it("getLastQueryEmbedding：空数组返回 null，有值返回数组", () => {
    const h = makeHybrid();
    expect(h.getLastQueryEmbedding()).toBeNull();
    (h as any).lastQueryEmbedding = [0.1, 0.2];
    expect(h.getLastQueryEmbedding()).toEqual([0.1, 0.2]);
  });

  it("loadFullContent 委托给 MemoryStore.getById", async () => {
    const h = makeHybrid();
    expect((await h.loadFullContent("m1"))!.id).toBe("m1");
    expect(await h.loadFullContent("nope")).toBeNull();
  });

  it("searchLayer4Fallback：没有 FragmentStore 时返回空", async () => {
    const h = makeHybrid();
    expect(await (h as any).searchLayer4Fallback("q", unitEmbedding(0), 5)).toEqual([]);
  });

  it("searchLayer4Fallback：映射 combinedScore/timestamp/from/is_failed", async () => {
    const fragmentStore = {
      searchHybrid: jest.fn(async () => [
        { id: "f1", content: "碎片一", embedding: unitEmbedding(0), combinedScore: 0.8, timestamp: 111, agent: "daqiang", from: "assistant", is_failed: true },
        { id: "f2", content: "碎片二", embedding: unitEmbedding(1), combinedScore: 0.6, timestamp: 222 },
      ]),
    };
    const h = makeHybrid({}, {}, fragmentStore);
    const out = await (h as any).searchLayer4Fallback("大哥 表格", unitEmbedding(0), 5);
    expect(fragmentStore.searchHybrid).toHaveBeenCalled();
    expect(out[0]).toMatchObject({ id: "f1", layer: 4, score: 0.8, createdAt: 111, from: "assistant", isFailed: true, agent: "daqiang" });
    expect(out[1]).toMatchObject({ id: "f2", score: 0.6, from: "", isFailed: false, agent: "unknown" });
  });

  it("searchLayer4Fallback：全 0 查询向量时走纯关键词", async () => {
    const fragmentStore = {
      searchHybrid: jest.fn(),
      searchByKeywords: jest.fn(async () => [{ id: "f1", content: "x", embedding: unitEmbedding(0), combinedScore: 0.7, timestamp: 1 }]),
    };
    const h = makeHybrid({}, {}, fragmentStore);
    await (h as any).searchLayer4Fallback("大哥 表格", new Array(1024).fill(0), 5);
    expect(fragmentStore.searchHybrid).not.toHaveBeenCalled();
    expect(fragmentStore.searchByKeywords).toHaveBeenCalledWith(["大哥", "表格"], 5);
  });

  it("searchLayer4Fallback：底层报错时返回空并记录", async () => {
    const err = jest.spyOn(console, "error").mockImplementation(() => {});
    const h = makeHybrid({}, {}, { searchHybrid: async () => { throw new Error("boom"); } });
    expect(await (h as any).searchLayer4Fallback("q", unitEmbedding(0), 5)).toEqual([]);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("keywordSearchLayer2：空查询直接返回空", async () => {
    const h = makeHybrid({}, {});
    expect(await (h as any).keywordSearchLayer2("   ", 5)).toEqual([]);
  });

  it("keywordSearchLayer2：命中行回表，失效行被过滤，分数归一化", async () => {
    const h = makeHybrid({}, {});
    const hits = await (h as any).keywordSearchLayer2("大哥 表格", 10);
    const ids = hits.map((m: any) => m.id);
    expect(ids).toContain("m1");
    expect(ids).not.toContain("m3"); // invalidAt > 0
    expect(hits[0].bm25Score).toBeLessThanOrEqual(1);
    expect(hits[0].bm25Score).toBeGreaterThan(0);
  });

  it("keywordSearchLayer2：底层异常时返回空并告警", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const h = makeHybrid({ memoryStore: { getTable: async () => { throw new Error("db down"); } } }, {});
    expect(await (h as any).keywordSearchLayer2("大哥", 5)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("keyword search failed"));
    warn.mockRestore();
  });

  it("getLayer2Bm25：60 秒内复用缓存，过期重建", async () => {
    const h = makeHybrid({}, {});
    const first = await (h as any).getLayer2Bm25();
    expect(await (h as any).getLayer2Bm25()).toBe(first);
    (h as any).layer2Bm25At -= 61000;
    expect(await (h as any).getLayer2Bm25()).not.toBe(first);
  });

  it("searchLayer1：没有 BM25 实例时返回空", async () => {
    const h = makeHybrid();
    (h as any).bm25Layer1 = null;
    expect(await (h as any).searchLayer1("正文", 5)).toEqual([]);
  });

  it("searchLayer1：解析 MEMORY.md 段落并检索，第二次走缓存", async () => {
    const h = makeHybrid({}, {});
    const out = await (h as any).searchLayer1("正文", 5);
    expect(out.length).toBeGreaterThan(0);
    expect(out[0].id).toMatch(/^mem-/);
    expect(out[0].embedding).toHaveLength(1024);
    const cache = (h as any).layer1Cache;
    expect(cache).not.toBeNull();
    await (h as any).searchLayer1("正文", 5);
    expect((h as any).layer1Cache).toBe(cache); // 缓存命中，没重建
  });

  it("parseMemoryMarkdownSections：解析 id/评分/标签/正文，过滤引用和列表", () => {
    const h = makeHybrid();
    const sections = (h as any).parseMemoryMarkdownSections(
      [
        "## 🧠 记忆：s1",
        "**评分**: 7",
        "**标签**: x, y",
        "正文一",
        "> 不收录",
        "- 不收录",
        "# 标题不收录",
        "",
        "## 🧠 记忆：s2",
        "正文二",
      ].join("\n")
    );
    expect(sections).toHaveLength(2);
    expect(sections[0]).toMatchObject({ id: "s1", score: 7, tags: ["x", "y"], content: "正文一" });
    expect(sections[1].content).toBe("正文二");
    expect(sections[1].score).toBe(5); // 没写评分用默认
  });

  it("parseMemoryMarkdownSections：空内容返回空数组", () => {
    const h = makeHybrid();
    expect((h as any).parseMemoryMarkdownSections("")).toEqual([]);
  });

  it("mergeAllResults：按 id 去重，L2/L3 优先于 L1", () => {
    const h = makeHybrid();
    const l23: any[] = [{ id: "a", content: "l2" }, { id: "b", content: "l2" }];
    const l1: any[] = [{ id: "b", content: "l1" }, { id: "c", content: "l1" }];
    const out = (h as any).mergeAllResults(l23, l1, {});
    expect(out.map((m: any) => [m.id, m.content])).toEqual([["a", "l2"], ["b", "l2"], ["c", "l1"]]);
  });

  it("boostL4Results：没有关键词原样返回；L4 按命中比例加分并封顶 1；非 L4 不动", () => {
    const h = makeHybrid();
    const input: any[] = [
      { id: "a", layer: 4, content: "大哥 喜欢 表格", score: 0.9 },
      { id: "b", layer: 2, content: "大哥 喜欢 表格", score: 0.2 },
      { id: "c", layer: 4, content: "无关内容", score: 0.4 },
    ];
    expect((h as any).boostL4Results(input, "a", [1])).toBe(input);

    const out = (h as any).boostL4Results(input, "大哥 表格 别的", [1]);
    expect(out[0].score).toBe(1); // 0.9 + 2/3 → 封顶 1
    expect(out[1].score).toBe(0.2); // 非 L4
    expect(out[2].score).toBe(0.4); // 命中 0
  });

  it("mmrRerank：结果不超过 limit 时原样返回", () => {
    const h = makeHybrid();
    const input: any[] = [{ id: "a" }];
    expect((h as any).mmrRerank(input, [1, 0], 5)).toBe(input);
  });

  it("mmrRerank：综合分、L1 兜底分、L4 降权、多样性与零向量都走通", () => {
    const h = makeHybrid();
    const results: any[] = [
      { id: "combined", embedding: [1, 0], combinedScore: 0.9, layer: 2, score: 5 },
      { id: "cosine", embedding: [0, 1], layer: 2, score: 5 },
      { id: "l1", embedding: new Array(1024).fill(0), layer: 1, score: 8 },
      { id: "l4-high", embedding: [1, 0], layer: 4, score: 0.8 },
      { id: "l4-low", embedding: [0, 1], layer: 4, score: 0.2 },
      { id: "zero", embedding: [], layer: 2, score: 5 },
    ];
    const out = (h as any).mmrRerank(results, [1, 0], 4, 0.5);
    expect(out).toHaveLength(4);
    expect(out[0].id).toBe("combined"); // 最高综合分
    expect(out.map((m: any) => m.id)).toContain("l1");
    // 选满后不重复
    expect(new Set(out.map((m: any) => m.id)).size).toBe(4);
  });

  it("mmrRerank：lambda=0 时纯多样性，与已选相似的结果被压后", () => {
    const h = makeHybrid();
    const results: any[] = [
      { id: "a", embedding: [1, 0], layer: 2, score: 5 },
      { id: "b", embedding: [1, 0], layer: 2, score: 5 }, // 与 a 完全相同
      { id: "c", embedding: [0, 1], layer: 2, score: 5 },
    ];
    const out = (h as any).mmrRerank(results, [1, 0], 2, 0);
    expect(out.map((m: any) => m.id)).toEqual(["a", "c"]);
  });

  it("cosineSimilarity：维度不一致或零向量返回 0", () => {
    const h = makeHybrid();
    const cos = (h as any).cosineSimilarity.bind(h);
    expect(cos([1, 0], [1, 0, 0])).toBe(0);
    expect(cos([], [])).toBe(0);
    expect(cos([0, 0], [1, 0])).toBe(0);
    expect(cos([1, 0], [1, 0])).toBeCloseTo(1);
  });

  it("syncBM25Index 是 no-op，isBM25Synced 恒为 true", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    const h = makeHybrid();
    await expect(h.syncBM25Index()).resolves.toBeUndefined();
    expect(h.isBM25Synced()).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no-op"));
    log.mockRestore();
  });
});
