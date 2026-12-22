/**
 * IntentAnalyzer：LLM 正常解析各意图分支；LLM 抛错 / 返回非 JSON / 缺字段时走兜底策略。
 * 用假 LLM 驱动，不连真实模型。
 */
import { IntentAnalyzer } from "../../src/retrieval/intent-analyzer";
import { LLMClient } from "../../src/dreaming/llm";

function fakeLLM(reply: string | Error): LLMClient & { complete: jest.Mock } {
  return {
    complete: jest.fn(async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    }),
  } as any;
}

describe("IntentAnalyzer.analyze", () => {
  beforeEach(() => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("解析完整 JSON：三种类型都保留，confidence 夹到 [0,1]，缺省 0.5", async () => {
    const llm = fakeLLM(JSON.stringify({
      intent: "查 Agnes 配置",
      queries: [
        { type: "memory", query: "Agnes 配置偏好", confidence: 0.9 },
        { type: "resource", query: "Agnes API 文档", confidence: 1.5 },
        { type: "skill", query: "Agnes 配置流程", confidence: -0.2 },
        { type: "memory", query: "没有置信度", },
      ],
    }));

    const out = await new IntentAnalyzer(llm).analyze("大哥的 Agnes 配置");

    expect(out.intent).toBe("查 Agnes 配置");
    expect(out.typedQueries).toEqual([
      { type: "memory", query: "Agnes 配置偏好", confidence: 0.9 },
      { type: "resource", query: "Agnes API 文档", confidence: 1 },
      { type: "skill", query: "Agnes 配置流程", confidence: 0 },
      { type: "memory", query: "没有置信度", confidence: 0.5 },
    ]);
    // originalQuery 必须是调用方传进来的原查询（曾经固定为 ''，导致解析失败时下游检索空串）
    expect(out.originalQuery).toBe("大哥的 Agnes 配置");
    // 查询被塞进 prompt，operation 固定为 intent_analysis
    const [prompt, operation] = llm.complete.mock.calls[0];
    expect(prompt).toContain("大哥的 Agnes 配置");
    expect(operation).toBe("intent_analysis");
  });

  it("markdown 代码块包裹的 JSON 也能提取", async () => {
    const llm = fakeLLM('```json\n{"intent":"部署","queries":[{"type":"resource","query":"部署文档","confidence":0.8}]}\n```');
    const out = await new IntentAnalyzer(llm).analyze("怎么部署");

    expect(out.intent).toBe("部署");
    expect(out.typedQueries).toEqual([{ type: "resource", query: "部署文档", confidence: 0.8 }]);
  });

  it("缺 intent 字段时用 unknown，queries 为空数组时返回空列表", async () => {
    const out = await new IntentAnalyzer(fakeLLM('{"queries":[]}')).analyze("q");
    expect(out.intent).toBe("unknown");
    expect(out.typedQueries).toEqual([]);
  });

  it("LLM 返回非 JSON：解析失败走兜底，保留原查询", async () => {
    const out = await new IntentAnalyzer(fakeLLM("我觉得你想找配置")).analyze("配置");

    expect(out.intent).toBe("auto-detected");
    // 兜底必须带原查询（曾经是空串，下游会检索空字符串、静默零结果）
    expect(out.typedQueries).toEqual([{ type: "memory", query: "配置", confidence: 0.8 }]);
  });

  it("JSON 缺 queries 字段：解析抛错后同样走兜底，保留原查询", async () => {
    const out = await new IntentAnalyzer(fakeLLM('{"intent":"x"}')).analyze("文档");
    expect(out.typedQueries).toEqual([{ type: "resource", query: "文档", confidence: 0.8 }]);
  });

  it("LLM 调用抛错：兜底按关键词拆出 memory/resource/skill", async () => {
    const llm = fakeLLM(new Error("network down"));
    const out = await new IntentAnalyzer(llm).analyze("怎么配置 API 文档");

    expect(out.intent).toBe("auto-detected");
    expect(out.originalQuery).toBe("怎么配置 API 文档");
    expect(out.typedQueries).toEqual([
      { type: "memory", query: "怎么配置 API 文档", confidence: 0.8 },
      { type: "resource", query: "怎么配置 API 文档", confidence: 0.8 },
      { type: "skill", query: "怎么配置 API 文档", confidence: 0.8 },
    ]);
  });

  it("LLM 调用抛错且无关键词命中：默认 memory 0.5", async () => {
    const out = await new IntentAnalyzer(fakeLLM(new Error("boom"))).analyze("随便问问");

    expect(out.originalQuery).toBe("随便问问");
    expect(out.typedQueries).toEqual([{ type: "memory", query: "随便问问", confidence: 0.5 }]);
  });

  it("兜底关键词大小写不敏感：喜欢 → memory，教程 → resource，流程 → skill", async () => {
    const out = await new IntentAnalyzer(fakeLLM(new Error("boom"))).analyze("喜欢 API 教程 流程");

    expect(out.typedQueries.map(q => q.type)).toEqual(["memory", "resource", "skill"]);
  });
});
