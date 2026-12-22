import { QueryRewriter } from "../../src/retrieval/query-rewriter";

describe("QueryRewriter 口语改写", () => {
  const rw = new QueryRewriter();

  it("去掉指代词但保留真正的查询内容", () => {
    const r = rw.rewrite("查一下那个 OpenClaw 配置");
    expect(r.rewritten).toContain("OpenClaw");
    expect(r.rewritten).toContain("配置");
    expect(r.rewritten).not.toBe("那个");
  });

  it("去掉「之前说过」但保留主题", () => {
    const r = rw.rewrite("之前说过 bge-m3 的问题");
    expect(r.rewritten).toContain("bge-m3");
    expect(r.rewritten).not.toContain("之前");
  });

  it("指代词在中间时不会丢掉前面的词", () => {
    const r = rw.rewrite("OpenClaw 这个项目怎么部署");
    expect(r.rewritten).toContain("OpenClaw");
    expect(r.rewritten).toContain("部署");
  });

  it("整句都是口语时退回原查询，不返回空串", () => {
    const r = rw.rewrite("那个");
    expect(r.rewritten).toBe("那个");
  });
});
