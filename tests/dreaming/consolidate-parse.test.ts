import { DreamingService } from "../../src/dreaming/consolidate";

/**
 * parseMemoryEntries / parseJson / salvage / fallback 的补充测试。
 * 已有 tests/dreaming/parse-entries.test.ts 覆盖「条数一致按下标分配 / 条数不一致为空 /
 * 模型自带 sourceIds」，这里只补它没覆盖的：裸数组、code fence、前后废话、字段缺失、
 * 坏 JSON 抢救、正则兜底、无效内容过滤。
 */
describe("parseMemoryEntries 解析与容错", () => {
  const svc = new DreamingService({ complete: jest.fn() } as any);

  it("裸数组（没有 entries 包装）→ 走 JSON 抢救，逐条捞回", () => {
    const text = JSON.stringify([
      { content: "大哥的公司搬到了深圳南山区科技园", tags: ["公司"] },
      { content: "大哥偏好简洁的中文沟通", tags: ["沟通"] },
    ]);
    const out = svc.parseMemoryEntries(text, ["f1", "f2"]);
    expect(out.map(e => e.content)).toEqual([
      "大哥的公司搬到了深圳南山区科技园",
      "大哥偏好简洁的中文沟通",
    ]);
    expect(out.map(e => e.tags)).toEqual([["公司"], ["沟通"]]);
    // 抢救出的条数与来源数一致 → 按下标分配
    expect(out.map(e => e.sourceIds)).toEqual([["f1"], ["f2"]]);
  });

  it("带 ```json code fence → 从代码块里取 JSON", () => {
    const text = "这是结果：\n```json\n" +
      JSON.stringify({ entries: [{ content: "大哥的公司搬到了深圳南山区科技园", tags: ["公司"] }] }) +
      "\n```\n请查收。";
    const out = svc.parseMemoryEntries(text, ["f1"]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ content: "大哥的公司搬到了深圳南山区科技园", tags: ["公司"], sourceIds: ["f1"] });
  });

  it("无 json 标注的 code fence 也能解析", () => {
    const text = "```\n" + JSON.stringify({ entries: [{ content: "大哥偏好简洁的中文沟通" }] }) + "\n```";
    const out = svc.parseMemoryEntries(text, []);
    expect(out.map(e => e.content)).toEqual(["大哥偏好简洁的中文沟通"]);
  });

  it("前后有废话（无 code fence）→ 截取第一个 { 到最后一个 }", () => {
    const text = "好的，已整理如下：\n" +
      JSON.stringify({ entries: [{ content: "大哥的公司搬到了深圳南山区科技园" }] }) +
      "\n以上，希望对大哥有帮助。";
    const out = svc.parseMemoryEntries(text, ["f1"]);
    expect(out.map(e => e.content)).toEqual(["大哥的公司搬到了深圳南山区科技园"]);
  });

  it("字段缺失：缺 tags 补 []，缺 content / 内容过短 / LLM 元输出残渣全部过滤", () => {
    const text = JSON.stringify({
      entries: [
        { tags: ["没有内容"] },
        { content: "太短" },
        { content: "Here is the JSON you asked for", tags: ["残渣"] },
        { content: "根据对话，大哥的公司搬到了深圳" },
        { content: "大哥的公司搬到了深圳南山区科技园", tags: ["公司"] },
      ],
    });
    const out = svc.parseMemoryEntries(text, ["f1"]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ content: "大哥的公司搬到了深圳南山区科技园", tags: ["公司"] });
    // 5 条产出 vs 1 个来源 → 不按下标分配
    expect(out[0].sourceIds).toEqual([]);
  });

  it("各种 LLM 元输出前缀都被判为无效", () => {
    const text = JSON.stringify({
      entries: [
        { content: "Sure, here are the memories extracted" },
        { content: "Let me analyze the conversation first" },
        { content: "I am an AI assistant without feelings" },
        { content: "As an AI, I cannot remember things" },
        { content: "Based on the fragments, the user moved" },
        { content: "我是大哥的助手，这是整理结果" },
        { content: "让我先看看这些碎片里有什么内容" },
        { content: "大哥偏好简洁的中文沟通方式" },
      ],
    });
    const out = svc.parseMemoryEntries(text, []);
    expect(out.map(e => e.content)).toEqual(["大哥偏好简洁的中文沟通方式"]);
  });

  it("entries 不是数组 → 不崩溃，兜底也为空", () => {
    expect(svc.parseMemoryEntries(JSON.stringify({ entries: "not-an-array" }), ["f1"])).toEqual([]);
    expect(svc.parseMemoryEntries(JSON.stringify({ entries: null }), ["f1"])).toEqual([]);
  });

  it("坏 JSON（对象间少逗号）→ 逐条抢救：tags/sourceIds 只留字符串并去重", () => {
    const text = '{"entries": [' +
      '{"content": "大哥的公司搬到了深圳南山区科技园", "tags": ["公司", 123]} ' +
      '{"content": "大哥偏好简洁的中文沟通", "sourceIds": ["f2", "f2", 7]} ' +
      '{"content": "大哥的公司搬到了深圳南山区科技园"}]}';
    const out = svc.parseMemoryEntries(text, ["f1", "f2"]);

    expect(out.map(e => e.content)).toEqual([
      "大哥的公司搬到了深圳南山区科技园",
      "大哥偏好简洁的中文沟通",
    ]);
    expect(out[0].tags).toEqual(["公司"]);
    expect(out[0].sourceIds).toEqual(["f1"]);
    expect(out[1].sourceIds).toEqual(["f2"]);
    expect(out[1].tags).toEqual([]);
  });

  it("抢救条数与来源数不一致 → sourceIds 一律为空", () => {
    const text = '{"entries": [{"content": "大哥的公司搬到了深圳南山区科技园"} {"content": "大哥偏好简洁的中文沟通"}]}';
    const out = svc.parseMemoryEntries(text, ["f1"]);
    expect(out).toHaveLength(2);
    expect(out.map(e => e.sourceIds)).toEqual([[], []]);
  });

  it("抢救时遇到带 entries 数组的完好对象 → 取它的 entries", () => {
    const text = '{"entries": [{"content": "大哥的公司搬到了深圳南山区科技园"}]} {"oops": }';
    const out = svc.parseMemoryEntries(text, ["f1"]);
    expect(out.map(e => e.content)).toEqual(["大哥的公司搬到了深圳南山区科技园"]);
    expect(out[0].sourceIds).toEqual(["f1"]);
  });

  it("完全不是 JSON 但有 bullet list → 正则兜底提取", () => {
    const text = "整理要点如下：\n- 大哥的公司搬到了深圳南山区科技园\n- 大哥偏好简洁的中文沟通";
    const out = svc.parseMemoryEntries(text, ["f1"]);
    expect(out.map(e => e.content)).toEqual([
      "大哥的公司搬到了深圳南山区科技园",
      "大哥偏好简洁的中文沟通",
    ]);
    expect(out.map(e => e.sourceIds)).toEqual([[], []]);
  });

  it("完全不是 JSON 但有编号列表 → 编号兜底（有 bullet 时优先 bullet）", () => {
    const numbered = "1. 大哥的公司搬到了深圳南山区科技园\n2. 大哥偏好简洁的中文沟通";
    expect(svc.parseMemoryEntries(numbered, []).map(e => e.content)).toEqual([
      "大哥的公司搬到了深圳南山区科技园",
      "大哥偏好简洁的中文沟通",
    ]);

    const mixed = "- 大哥的公司搬到了深圳南山区科技园\n1. 大哥偏好简洁的中文沟通";
    expect(svc.parseMemoryEntries(mixed, []).map(e => e.content)).toEqual([
      "大哥的公司搬到了深圳南山区科技园",
    ]);
  });

  it("空字符串 / 纯文本垃圾 → 返回空数组，不把原文当记忆", () => {
    expect(svc.parseMemoryEntries("", ["f1"])).toEqual([]);
    expect(svc.parseMemoryEntries("模型今天什么都没说清楚", ["f1"])).toEqual([]);
  });

  it("sourceIds 不是数组（字符串 / 空数组）→ 忽略，按条数决定是否下标分配", () => {
    const text = JSON.stringify({
      entries: [
        { content: "大哥的公司搬到了深圳南山区科技园", sourceIds: "f1" },
        { content: "大哥偏好简洁的中文沟通", sourceIds: [] },
      ],
    });
    const out = svc.parseMemoryEntries(text, ["f1", "f2"]);
    expect(out.map(e => e.sourceIds)).toEqual([["f1"], ["f2"]]);
  });
});
