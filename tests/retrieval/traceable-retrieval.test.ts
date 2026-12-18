/**
 * TraceableHybridRetrieval + TraceBuilder：验证 trace 记录、意图分析分支、
 * 结果合并去重、错误透传与 printTrace 输出。
 * 下层 HybridRetrieval.retrieve 用 spy 替换成假实现，不碰真实数据层。
 */
import { HybridRetrieval } from "../../src/retrieval/hybrid";
import { TraceableHybridRetrieval } from "../../src/retrieval/traceable-retrieval";
import { TraceBuilder, printTrace, RetrievalTrace } from "../../src/retrieval/trace";

function mem(id: string, content = id): any {
  return { id, content, embedding: [], score: 1, tags: [], createdAt: 0, updatedAt: 0, sourceFragments: [] };
}

function makeTraceable(llm?: any) {
  return new TraceableHybridRetrieval(
    {} as any, // memoryStore
    {} as any, // archiveStore
    {} as any, // embeddingService
    {} as any, // memoryMDStore
    undefined, // fragmentStore
    undefined, // bm25Config
    llm
  );
}

describe("TraceableHybridRetrieval.retrieve", () => {
  let retrieveSpy: jest.SpyInstance;

  beforeEach(() => {
    retrieveSpy = jest.spyOn(HybridRetrieval.prototype, "retrieve").mockResolvedValue([mem("default")]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("未启用 trace：直接透传 query/options 给下层，并记录 search_all 步骤", async () => {
    const tr = makeTraceable();

    const out = await tr.retrieve("q", { limit: 5 });

    expect(out.map(r => r.id)).toEqual(["default"]);
    expect(retrieveSpy).toHaveBeenCalledTimes(1);
    expect(retrieveSpy.mock.calls[0][0]).toBe("q");
    expect(retrieveSpy.mock.calls[0][1]).toMatchObject({ limit: 5, target_type: undefined });

    const trace = tr.getLastTrace()!;
    expect(trace.query).toBe("q");
    expect(trace.steps.map(s => s.step)).toEqual(["search_all", "search_all", "merge_results", "complete"]);
    expect(trace.resultCount).toBe(1);
  });

  it("有 LLM 且 enableTrace：按意图分别检索、合并去重，trace 记录意图与各步结果数", async () => {
    const llm = {
      complete: jest.fn(async () => JSON.stringify({
        intent: "混合意图",
        queries: [
          { type: "memory", query: "m-q", confidence: 0.9 },
          { type: "resource", query: "r-q", confidence: 0.8 },
        ],
      })),
    };
    retrieveSpy.mockImplementation(async (q: string) =>
      q === "m-q" ? [mem("m1"), mem("shared")] : [mem("shared"), mem("r1")]
    );

    const tr = makeTraceable(llm);
    const out = await tr.retrieve("混合查询", { enableTrace: true, enableIntent: true });

    expect(out.map(r => r.id).sort()).toEqual(["m1", "r1", "shared"]);
    expect(retrieveSpy.mock.calls.map(c => [c[0], c[1].target_type])).toEqual([
      ["m-q", "memory"],
      ["r-q", "resource"],
    ]);

    const trace = tr.getLastTrace()!;
    expect(trace.steps.map(s => s.step)).toEqual([
      "intent_analysis", "intent_analysis",
      "search_memory", "search_memory",
      "search_resource", "search_resource",
      "merge_results", "complete",
    ]);
    expect(trace.steps[0].details).toEqual({ intent: "混合意图", queryCount: 2 });
    expect(trace.steps[1].duration_ms).toEqual(expect.any(Number));
    expect(trace.resultCount).toBe(3);
  });

  it("有 LLM 但 enableTrace=false：不调用意图分析", async () => {
    const llm = { complete: jest.fn() };

    await makeTraceable(llm).retrieve("q", { enableTrace: false });

    expect(llm.complete).not.toHaveBeenCalled();
  });

  it("下层抛错：trace 记录 error，错误继续抛给调用方，lastTrace 不更新", async () => {
    retrieveSpy.mockRejectedValue(new Error("下层炸了"));
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    const tr = makeTraceable();
    await expect(tr.retrieve("q", { printTrace: true })).rejects.toThrow("下层炸了");

    expect(tr.getLastTrace()).toBeNull();
    const printed = logSpy.mock.calls.map(c => c.join(" ")).join("\n");
    expect(printed).toContain("[error]");
    expect(printed).toContain("error: 下层炸了");
  });

  it("printTrace=true 时打印成功 trace", async () => {
    retrieveSpy.mockResolvedValue([mem("a"), mem("b")]);
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    const out = await makeTraceable().retrieve("q", { printTrace: true });

    expect(out).toHaveLength(2);
    const printed = logSpy.mock.calls.map(c => c.join(" ")).join("\n");
    expect(printed).toContain("=== Retrieval Trace ===");
    expect(printed).toContain("Results: 2");
    expect(printed).toContain("[search_all]");
  });
});

describe("TraceBuilder / printTrace", () => {
  it("timedStep 记录耗时并返回结果；finish 汇总 query/resultCount", async () => {
    const tb = new TraceBuilder("q");

    const value = await tb.timedStep("s1", async () => 42);
    tb.step("s2", { n: 1 });

    expect(value).toBe(42);
    const steps = tb.getSteps();
    expect(steps.map(s => s.step)).toEqual(["s1", "s2"]);
    expect(steps[0].details).toEqual({ success: true });
    expect(typeof steps[0].duration_ms).toBe("number");

    const trace = tb.finish(3);
    expect(trace).toMatchObject({ query: "q", resultCount: 3 });
    expect(trace.steps).toHaveLength(2);
    expect(typeof trace.totalDurationMs).toBe("number");
  });

  it("timedStep 失败时记录 error 并继续抛出", async () => {
    const tb = new TraceBuilder("q");

    await expect(tb.timedStep("boom", async () => { throw new Error("kaput"); })).rejects.toThrow("kaput");

    expect(tb.getSteps()[0].details).toEqual({ success: false, error: "kaput" });
  });

  it("printTrace 打印对象 details 与 error", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const trace: RetrievalTrace = {
      query: "q",
      totalDurationMs: 5,
      resultCount: 2,
      steps: [
        { step: "s1", timestamp: 0, duration_ms: 3, details: { success: true, obj: { a: 1 }, plain: "x" } },
        { step: "s2", timestamp: 0, details: { success: false, error: "boom" } },
      ],
    };

    printTrace(trace);

    const out = logSpy.mock.calls.map(c => c.join(" ")).join("\n");
    expect(out).toContain("[s1] (3ms)");
    expect(out).toContain('obj: {"a":1}');
    expect(out).toContain("plain: x");
    expect(out).toContain("error: boom");
  });
});
