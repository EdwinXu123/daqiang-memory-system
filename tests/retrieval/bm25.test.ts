import { BM25Retriever } from "../../src/retrieval/bm25";

describe("BM25Retriever", () => {
  it("中文文档能被中文查询命中", () => {
    const bm25 = new BM25Retriever({ minTermLength: 2 }); // 与 system.ts 的线上配置一致
    bm25.addDocument("1", "大哥把网盘部署在腾讯云东京的机器上");
    bm25.addDocument("2", "记忆系统用 LanceDB 存向量");
    bm25.addDocument("3", "今天天气不错");

    const hits = bm25.search("网盘", 10).map(h => h.id);
    expect(hits).toContain("1");
    expect(hits).not.toContain("3");
  });

  it("英文查询大小写不敏感", () => {
    const bm25 = new BM25Retriever();
    bm25.addDocument("a", "Memory is stored in LanceDB tables");
    bm25.addDocument("b", "完全不相关的一句话");

    expect(bm25.search("lancedb").map(h => h.id)).toEqual(["a"]);
    expect(bm25.search("LANCEDB").map(h => h.id)).toEqual(["a"]);
  });

  it("中英混排都能切出 token", () => {
    const bm25 = new BM25Retriever();
    bm25.addDocument("mix", "用 qzpan 做网盘，部署在 VPS 上");

    const hits = bm25.search("qzpan 网盘", 10).map(h => h.id);
    expect(hits).toEqual(["mix"]);
  });
});
