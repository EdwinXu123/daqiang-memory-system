/**
 * L2 关键词检索：中文必须能召回。
 * 背景：LanceDB 默认 FTS 分词器不切中文，实测召回率 0-6%；
 * 改用进程内 bigram BM25 后，这里锁住「中文查询能命中中文内容」这一行为。
 */

import { HybridRetrieval } from "../../src/retrieval/hybrid";

function fakeMemoryStore(rows: any[]) {
  return {
    getTable: async () => ({
      query: () => ({
        select: () => ({ toArray: async () => rows }),
        where: (cond: string) => ({
          toArray: async () => {
            const ids = [...cond.matchAll(/'([^']+)'/g)].map(m => m[1]);
            return rows.filter(r => ids.includes(r.id));
          }
        })
      })
    })
  };
}

const ROWS = [
  { id: "m1", content: "OpenClaw 网关重启后，飞书连接恢复了", score: 5, createdAt: 1, updatedAt: 1 },
  { id: "m2", content: "完全无关的一条：今天天气不错", score: 5, createdAt: 1, updatedAt: 1 },
  { id: "m3", content: "english only content about embeddings", score: 5, createdAt: 1, updatedAt: 1 },
];

describe("HybridRetrieval.keywordSearchLayer2", () => {
  it("中文词能召回包含它的记忆", async () => {
    const h = new HybridRetrieval(fakeMemoryStore(ROWS) as any, {} as any, {} as any, {} as any);
    const res = await (h as any).keywordSearchLayer2("网关", 10);

    expect(res.length).toBeGreaterThan(0);
    expect(res[0].id).toBe("m1");
    expect(res[0].bm25Score).toBeGreaterThan(0);
  });

  it("英文词也能召回", async () => {
    const h = new HybridRetrieval(fakeMemoryStore(ROWS) as any, {} as any, {} as any, {} as any);
    const res = await (h as any).keywordSearchLayer2("embeddings", 10);

    expect(res.map((r: any) => r.id)).toContain("m3");
  });

  it("完全无关的查询不返回结果", async () => {
    const h = new HybridRetrieval(fakeMemoryStore(ROWS) as any, {} as any, {} as any, {} as any);
    const res = await (h as any).keywordSearchLayer2("量子力学", 10);

    expect(res).toEqual([]);
  });
});
