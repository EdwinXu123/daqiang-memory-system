import { MMRReranker } from "../../src/retrieval/rerank";

function mem(id: string, embedding: number[], extra: Partial<any> = {}): any {
  return {
    id,
    content: `content-${id}`,
    embedding,
    score: 5,
    tags: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sourceFragments: [],
    ...extra,
  };
}

const DAY = 24 * 60 * 60 * 1000;

describe("MMRReranker.rerank", () => {
  it("结果数不超过 limit 时原样返回", () => {
    const r = new MMRReranker({ limit: 5 });
    const input = [mem("a", [1, 0]), mem("b", [0, 1])];
    expect(r.rerank(input, [1, 0])).toBe(input);
  });

  it("结果数不超过 limit 但有信号时补 lastReferencedAt，不改变顺序", () => {
    const r = new MMRReranker({ limit: 5, recencyWeight: 0.3 });
    const input = [mem("a", [1, 0]), mem("b", [0, 1])];
    const stats = new Map([["b", { recallCount: 1, avgRelevance: 0.5, lastRecalledAt: 123 }]]);
    const out = r.rerank(input, [1, 0], undefined, stats);
    expect(out.map(m => m.id)).toEqual(["a", "b"]);
    expect(out[1].lastReferencedAt).toBe(123);
    expect(out[0].lastReferencedAt).toBeUndefined();
  });

  it("超过 limit 时按 MMR 选出 limit 条且不重复", () => {
    const r = new MMRReranker({ limit: 2, lambda: 0.3 });
    const input = [
      mem("a", [1, 0]),
      mem("b", [0.99, 0.01]), // 与 a 几乎一样
      mem("c", [0, 1]),       // 与 a 正交
    ];
    const out = r.rerank(input, [1, 0]);
    expect(out).toHaveLength(2);
    expect(out[0].id).toBe("a");
    expect(out[1].id).toBe("c"); // 多样性压过 b
  });

  it("lambda=1 时退化为纯相关性排序", () => {
    const r = new MMRReranker({ limit: 2, lambda: 1 });
    const input = [mem("a", [0.6, 0.8]), mem("b", [1, 0]), mem("c", [0, 1])];
    const out = r.rerank(input, [1, 0]);
    expect(out.map(m => m.id)).toEqual(["b", "a"]);
  });

  it("没有可用向量时退回自身 score（0-10 → 0-1）", () => {
    const r = new MMRReranker({ limit: 1, lambda: 1 });
    const input = [mem("low", [0, 0], { score: 1 }), mem("high", [0, 0], { score: 9 })];
    expect(r.rerank(input, [1, 0])[0].id).toBe("high");
  });

  it("查询向量为零向量时不产生 NaN，仍按多样性选择", () => {
    const r = new MMRReranker({ limit: 2, lambda: 0 });
    const input = [mem("a", [1, 0]), mem("b", [1, 0]), mem("c", [0, 1])];
    const out = r.rerank(input, [0, 0]);
    expect(out.map(m => m.id)).toEqual(["a", "c"]);
  });

  it("recencyWeight 生效：新鲜的结果排前", () => {
    const r = new MMRReranker({ limit: 2, lambda: 1, recencyWeight: 0.9, recencyHalfLifeDays: 14 });
    const now = Date.now();
    const input = [
      mem("old", [1, 0], { lastReferencedAt: now - 60 * DAY }),
      mem("fresh", [0.9, 0.1], { lastReferencedAt: now }),
      mem("mid", [0.95, 0.05], { lastReferencedAt: now - 7 * DAY }),
    ];
    const out = r.rerank(input, [1, 0]);
    expect(out[0].id).toBe("fresh");
  });

  it("signalStats 的高质量召回延长保鲜期", () => {
    const r = new MMRReranker({ limit: 1, lambda: 1, recencyWeight: 0.9 });
    const t = Date.now() - 7 * DAY;
    const input = [mem("plain", [0.95, 0.05], { lastReferencedAt: t }), mem("hot", [0.9, 0.1])];
    const stats = new Map([["hot", { recallCount: 10, avgRelevance: 0.9, lastRecalledAt: t }]]);
    const out = r.rerank(input, [1, 0], undefined, stats);
    expect(out[0].id).toBe("hot");
  });

  it("lastReferencedAt 是 BigInt 时也能算（LanceDB Int64）", () => {
    const r = new MMRReranker({ limit: 1, lambda: 1, recencyWeight: 1 });
    const input = [mem("big", [1, 0], { lastReferencedAt: BigInt(Date.now()) })];
    const out = r.rerank(input, [1, 0], 1);
    expect(out).toHaveLength(1);
  });

  it("空输入返回空数组", () => {
    expect(new MMRReranker().rerank([], [1, 0])).toEqual([]);
  });
});

describe("MMRReranker.rerankWithEmbeddings", () => {
  it("不超过 limit 时原样返回", () => {
    const input = [mem("a", [1, 0])];
    expect(new MMRReranker({ limit: 3 }).rerankWithEmbeddings(input)).toBe(input);
  });

  it("按 querySimilarity + 多样性选择", () => {
    const r = new MMRReranker({ limit: 2, lambda: 0.3 });
    const input = [
      mem("a", [1, 0], { querySimilarity: 0.9 }),
      mem("b", [0.99, 0.01], { querySimilarity: 0.85 }),
      mem("c", [0, 1], { querySimilarity: 0.5 }),
    ];
    const out = r.rerankWithEmbeddings(input);
    expect(out.map(m => m.id)).toEqual(["a", "c"]);
  });

  it("缺 querySimilarity 视为 0", () => {
    const r = new MMRReranker({ limit: 1, lambda: 1 });
    const out = r.rerankWithEmbeddings([mem("a", [1, 0], { querySimilarity: 0.4 }), mem("b", [0, 1])]);
    expect(out[0].id).toBe("a");
  });

  it("recency 参与综合分", () => {
    const r = new MMRReranker({ limit: 1, lambda: 0.1, recencyWeight: 1 });
    const now = Date.now();
    const input = [
      mem("old", [1, 0], { querySimilarity: 1, lastReferencedAt: now - 30 * DAY }),
      mem("new", [0, 1], { querySimilarity: 0, lastReferencedAt: now }),
    ];
    expect(r.rerankWithEmbeddings(input)[0].id).toBe("new");
  });
});
