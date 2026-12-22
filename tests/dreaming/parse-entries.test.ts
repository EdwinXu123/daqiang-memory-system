import { DreamingService } from "../../src/dreaming/consolidate";

/**
 * parseMemoryEntries 的来源分配回归测试。
 * 曾经在 map 回调里引用 entries.length（自己还在初始化中）→ TDZ 崩溃：
 * "Cannot access 'entries' before initialization"，做梦整批失败。
 */
describe("parseMemoryEntries 来源分配", () => {
  const svc = new DreamingService({ complete: jest.fn() } as any);

  it("模型没给 sourceIds、条数一致时按下标分配", () => {
    const text = JSON.stringify({
      entries: [
        { content: "大哥的公司搬到了深圳南山区科技园", tags: ["公司"] },
        { content: "大哥偏好直接简洁的沟通方式", tags: [] },
      ],
    });
    const out = svc.parseMemoryEntries(text, ["f1", "f2"]);
    expect(out.map(e => e.sourceIds)).toEqual([["f1"], ["f2"]]);
  });

  it("条数不一致时宁可为空也不张冠李戴", () => {
    const text = JSON.stringify({ entries: [{ content: "大哥的公司搬到了深圳南山区科技园" }] });
    const out = svc.parseMemoryEntries(text, ["f1", "f2", "f3"]);
    expect(out[0].sourceIds).toEqual([]);
  });

  it("模型自带 sourceIds：真实的保留，编造的丢弃后按下标兜底", () => {
    const real = JSON.stringify({ entries: [{ content: "大哥的公司搬到了深圳南山区科技园", sourceIds: ["f1"] }] });
    expect(svc.parseMemoryEntries(real, ["f1"])[0].sourceIds).toEqual(["f1"]);

    // 模型编造的 id 会让真实来源碎片失去 TTL 豁免，必须过滤
    const fake = JSON.stringify({ entries: [{ content: "大哥的公司搬到了深圳南山区科技园", sourceIds: ["x9"] }] });
    expect(svc.parseMemoryEntries(fake, ["f1"])[0].sourceIds).toEqual(["f1"]);
  });
});
