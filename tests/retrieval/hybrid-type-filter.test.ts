/**
 * target_type 过滤必须真正生效：
 * L2 有 type 字段可以过滤；L1 段落、L3 归档、L4 碎片都没有 type 字段，
 * 按类型检索时只能跳过，不能混进结果里。
 */
import { HybridRetrieval } from "../../src/retrieval/hybrid";

function mem(id: string, type: string) {
  return {
    id,
    content: `内容 ${id}`,
    embedding: new Array(1024).fill(0.1),
    score: 5,
    tags: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sourceFragments: [],
    type,
  };
}

function buildFakes() {
  const calls = { l1: 0, l3: 0, l4: 0 };
  const memoryStore = {
    search: async () => [mem("m-resource", "resource"), mem("m-memory", "memory")],
    getMemoryTable: async () => { throw new Error("不该走到 L2 FTS"); },
  };
  const archiveStore = {
    search: async () => {
      calls.l3++;
      return [{
        id: "a1",
        content: "归档内容",
        embedding: new Array(1024).fill(0.1),
        score: 5,
        sourceFragments: [],
        demotedAt: Date.now(),
        lastReferenced: Date.now(),
        vectorScore: 0.9,
        bm25Score: 0.9,
      }];
    },
  };
  const embeddingService = { embed: async () => new Array(1024).fill(0.1) };
  const memoryMDStore = {
    getMarkdownContent: async () => {
      calls.l1++;
      return "## 大哥的偏好\n喜欢简洁回答\n";
    },
  };
  const fragmentStore = {
    searchHybrid: async () => {
      calls.l4++;
      return [];
    },
  };
  return { calls, memoryStore, archiveStore, embeddingService, memoryMDStore, fragmentStore };
}

describe("HybridRetrieval target_type 过滤", () => {
  it("指定 target_type 时只返回该类型，并跳过没有类型字段的 L1/L3/L4", async () => {
    const f = buildFakes();
    const retrieval = new HybridRetrieval(
      f.memoryStore as any,
      f.archiveStore as any,
      f.embeddingService as any,
      f.memoryMDStore as any,
      f.fragmentStore as any,
      {} // 启用 L1 BM25
    );

    const results = await retrieval.retrieve("网盘", { target_type: "resource", useBM25: false });

    expect(results.map(r => r.id)).toEqual(["m-resource"]);
    expect(results.every(r => (r as any).type === "resource")).toBe(true);
    expect(f.calls).toEqual({ l1: 0, l3: 0, l4: 0 });
  });

  it("不指定 target_type 时 L1/L3/L4 照常参与", async () => {
    const f = buildFakes();
    const retrieval = new HybridRetrieval(
      f.memoryStore as any,
      f.archiveStore as any,
      f.embeddingService as any,
      f.memoryMDStore as any,
      f.fragmentStore as any,
      {}
    );

    await retrieval.retrieve("网盘", { useBM25: false });

    expect(f.calls.l3).toBe(1);
    expect(f.calls.l4).toBe(1);
    expect(f.calls.l1).toBe(1);
  });
});
