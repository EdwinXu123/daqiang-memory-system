import { MMRReranker } from "../../src/retrieval/rerank";
import type { Memory } from "../../src/data/memory";

function mem(id: string, embedding: number[], score = 5): Memory {
  return {
    id,
    content: `memory ${id}`,
    embedding,
    score,
    tags: [],
    createdAt: 0,
    updatedAt: 0,
    sourceFragments: [],
  };
}

describe("MMRReranker 零向量处理", () => {
  it("零向量条目不会产生 NaN，且能按自身评分参与排序", () => {
    const reranker = new MMRReranker({ lambda: 0.8, limit: 1, recencyWeight: 0 });
    // 第 0 条有真实向量但与查询正交；第 1 条是 L1 式零向量但评分高
    const results = [mem("real", [0, 1], 1), mem("l1", [0, 0], 10)];

    const out = reranker.rerank(results, [1, 0], 1);

    expect(out).toHaveLength(1);
    // 修复前 relevance 为 NaN，NaN 比较恒 false → 永远选第 0 条
    expect(out[0].id).toBe("l1");
  });
});
