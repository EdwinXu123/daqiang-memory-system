/**
 * 检索主路径：retrieve() 把 L2 向量 / L3 归档 / L4 碎片兜底 / L1 热缓存串起来，
 * 合并去重后按 MMR 重排并截断到 limit。
 * 各层的内部细节（分词、类型过滤）在别的测试文件里覆盖，这里盯整条链路。
 */
import { HybridRetrieval } from "../../src/retrieval/hybrid";

const EMB = new Array(1024).fill(0);
EMB[0] = 1;
const EMB2 = new Array(1024).fill(0);
EMB2[1] = 1;

function mem(id: string, content: string, embedding: number[], score = 5, extra: any = {}) {
  return {
    id,
    content,
    embedding,
    score,
    tags: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sourceFragments: [],
    ...extra,
  };
}

function buildFakes() {
  const calls = { l1: 0, l2vec: 0, l3: 0, l4: 0 };
  const memoryStore = {
    search: async () => {
      calls.l2vec++;
      return [mem("m1", "L2 内容：网盘部署在腾讯云", EMB, 9), mem("m2", "L2 内容：回答要简洁", EMB2, 5)];
    },
    getMemoryTable: async () => { throw new Error("useBM25=false 不该走 L2 FTS"); },
  };
  const archiveStore = {
    search: async () => {
      calls.l3++;
      return [{
        ...mem("a1", "L3 归档内容：旧版本的部署说明", EMB2, 7),
        demotedAt: Date.now(),
        lastReferenced: Date.now(),
        vectorScore: 0.9,
        bm25Score: 0.9,
      }];
    },
  };
  const embeddingService = { embed: async () => EMB };
  const memoryMDStore = {
    getMarkdownContent: async () => {
      calls.l1++;
      return "## 大哥的偏好\n喜欢简洁回答\n";
    },
  };
  const fragmentStore = {
    searchHybrid: async () => {
      calls.l4++;
      // 故意和 L2 的 m2 撞 id：合并时必须以主层为准，不能出现两条
      return [{
        id: "m2",
        content: "L4 兜底：m2 的碎片副本",
        embedding: EMB2,
        combinedScore: 0.8,
        timestamp: Date.now(),
        from: "assistant",
      }];
    },
  };
  return { calls, memoryStore, archiveStore, embeddingService, memoryMDStore, fragmentStore };
}

function make(f: ReturnType<typeof buildFakes>) {
  return new HybridRetrieval(
    f.memoryStore as any,
    f.archiveStore as any,
    f.embeddingService as any,
    f.memoryMDStore as any,
    f.fragmentStore as any,
    {} // 启用 L1 BM25
  );
}

describe("HybridRetrieval.retrieve 主路径", () => {
  it("各层结果合并去重：同 id 以主层为准，L4 副本不重复出现", async () => {
    const f = buildFakes();
    // minScore=0：本用例只关心合并去重，不关心分数阈值
    const out = await make(f).retrieve("网盘 部署", { useBM25: false, limit: 10, minScore: 0 });

    const ids = out.map(r => r.id);
    expect(new Set(ids).size).toBe(ids.length); // 无重复
    expect(ids).toEqual(expect.arrayContaining(["m1", "m2", "a1"]));
    expect(out.find(r => r.id === "m2")!.content).toBe("L2 内容：回答要简洁");
    expect(f.calls).toMatchObject({ l2vec: 1, l3: 1, l4: 1, l1: 1 });
  });

  it("fusionMode=rrf：按名次融合，两条列表都为 0 的结果不参与", async () => {
    const f = buildFakes();
    const out = await make(f).retrieve("网盘 部署", { useBM25: false, limit: 10, fusionMode: "rrf" });

    const ids = out.map(r => r.id);
    expect(ids).toContain("m1"); // 向量列表命中
    expect(ids).toContain("a1"); // 关键词列表命中
    // m2 两条列表都没进（向量分 0、关键词分 0），加权和模式下靠 0.35 的分数存在，RRF 下不参与
    expect(out.find(r => r.content === "L2 内容：回答要简洁")).toBeUndefined();
  });

  it("默认 minScore 会过滤掉向量分太低的 L2 结果（同 id 只剩 L4 兜底副本）", async () => {
    const f = buildFakes();
    const out = await make(f).retrieve("网盘 部署", { useBM25: false, limit: 10 });

    // m2 的向量分 0.5 × 0.7 = 0.35 < 0.5，L2 那条被阈值卡掉，L4 的同 id 副本补进来
    const m2 = out.find(r => r.id === "m2");
    expect(m2).toBeDefined();
    expect((m2 as any).layer).toBe(4);
    expect(m2!.content).toBe("L4 兜底：m2 的碎片副本");
    expect(out.map(r => r.id)).toContain("m1");
  });

  it("带上 layer 标记：L2=2、L3=3、L4=4", async () => {
    const f = buildFakes();
    const out = await make(f).retrieve("网盘 部署", { useBM25: false, limit: 10 });

    expect((out.find(r => r.id === "m1") as any).layer).toBe(2);
    expect((out.find(r => r.id === "a1") as any).layer).toBe(3);
  });

  it("limit 生效，并按融合分排序（L3 的 0.9 高于 L2 的 0.7）", async () => {
    const f = buildFakes();
    const out = await make(f).retrieve("网盘 部署", { useBM25: false, limit: 2 });

    expect(out).toHaveLength(2);
    // 排序优先用向量+关键词的融合分，不是单看 cosine
    expect(out[0].id).toBe("a1");
  });

  it("embedding 服务抖动时退化：不抛错，仍能返回关键词/热缓存结果", async () => {
    const f = buildFakes();
    f.embeddingService.embed = async () => { throw new Error("embedding 超时"); };
    const out = await make(f).retrieve("网盘", { useBM25: false, limit: 5 });

    expect(Array.isArray(out)).toBe(true);
    expect(f.calls.l1).toBe(1);
  });
});
