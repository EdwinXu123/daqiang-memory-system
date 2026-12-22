import { DreamingService } from "../../src/dreaming/consolidate";
import { Fragment } from "../../src/data/fragments";
import { Memory } from "../../src/data/memory";

/**
 * consolidate() 全链路测试：
 * summarize → merge → contradiction → dedup → score → generateSummaries
 * 全部用假 LLM 驱动，不连网络、不碰数据库。
 */

function frag(id: string, content: string, from = "user"): Fragment {
  return {
    id,
    content,
    embedding: [],
    sessionId: "s-1",
    from,
    timestamp: Date.UTC(2026, 11, 18, 4, 0, 0),
    tags: [],
    isDreamed: false,
    isFailed: false,
    agent: "hermes",
    isExpired: false,
    dreamAttempts: 0,
    dreamRetryAfter: 0,
  };
}

function mem(partial: Partial<Memory> & { id: string; content: string }): Memory {
  return {
    embedding: new Array(8).fill(0),
    score: 5,
    tags: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sourceFragments: [],
    ...partial,
  } as Memory;
}

/** 包成 {"entries": [...]} 的合法响应 */
function entries(list: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ entries: list, ...extra });
}

type Handler = (prompt: string, op: string) => string;

/** 可编程假 LLM：按 operation 分派，未定义的 operation 走 fallback */
function makeLlm(handlers: Record<string, Handler>, fallback: Handler = () => "{}") {
  const complete = jest.fn(async (prompt: string, op = "") => {
    const handler = handlers[op] ?? fallback;
    return handler(prompt, op);
  });
  return { complete };
}

/** 记录每次调用的 operation 顺序 */
function opsOf(llm: { complete: jest.Mock }): string[] {
  return llm.complete.mock.calls.map(c => c[1] as string);
}

/** 假 embedding：文本 → 向量，可指定某些文本失败 */
function makeEmbedding(
  vectorFor: (text: string) => number[],
  opts: { failFor?: (text: string) => boolean } = {}
) {
  const embed = jest.fn(async (text: string) => {
    if (opts.failFor?.(text)) throw new Error(`embed 失败: ${text}`);
    return vectorFor(text);
  });
  const embedBatch = jest.fn(async (texts: string[]) =>
    texts.map(t => (opts.failFor?.(t) ? null : vectorFor(t)))
  );
  return { embed, embedBatch };
}

describe("consolidate 全链路", () => {
  it("空碎片 + 空记忆 → 直接返回 []，不调 LLM", async () => {
    const llm = makeLlm({});
    const svc = new DreamingService(llm as any);
    await expect(svc.consolidate([], [])).resolves.toEqual([]);
    expect(llm.complete).not.toHaveBeenCalled();
  });

  it("只有旧记忆也算空批次：consolidate 只产出新记忆，不返回入参里的旧 L2", async () => {
    const llm = makeLlm({});
    const svc = new DreamingService(llm as any);
    const old = mem({ id: "m-old", content: "大哥的公司在北京" });
    await expect(svc.consolidate([], [old])).resolves.toEqual([]);
    expect(llm.complete).not.toHaveBeenCalled();
  });

  it("summarize → merge → contradiction → dedup → score → generateSummaries 全链路结果正确", async () => {
    const llm = makeLlm({
      summarize: () => entries([
        { content: "大哥的公司搬到了深圳南山区科技园", tags: ["公司"] },
        { content: "大哥偏好简洁的中文沟通", tags: ["沟通"] },
      ]),
      merge: () => entries([
        { content: "大哥的公司搬到了深圳南山区科技园", tags: ["公司", "地点"], sourceIds: ["f1"] },
        { content: "大哥偏好简洁的中文沟通", tags: ["沟通"] },
        { content: "大哥常驻深圳南山区办公室办公", tags: ["地点"] },
      ]),
      contradiction: () => JSON.stringify({
        contradictions: [{ index1: 0, index2: 1, resolution: "keep_newer", reason: "同一件事的两种说法" }],
        removed: [],
        retained: [0, 1, 2],
      }),
      scoreBatch: () => JSON.stringify({ scores: { "[0]": 9, "[1]": 3 } }),
      abstract: () => JSON.stringify({
        summaries: [
          { abstract: "沟通偏好", overview: "偏好简洁的中文沟通" },
          { abstract: "常驻深圳", overview: "在深圳办公" },
        ],
      }),
    });
    const logger = {
      llmCall: jest.fn(),
      consolidateStart: jest.fn(),
      consolidateStep: jest.fn(),
      consolidateEnd: jest.fn(),
    };
    const svc = new DreamingService(llm as any, undefined, logger as any);

    const out = await svc.consolidate(
      [frag("f1", "大哥把公司搬到了深圳南山区科技园"), frag("f2", "大哥说以后通信用中文，简洁点")],
      []
    );

    // 六个阶段全部按顺序走到
    expect(opsOf(llm)).toEqual(["summarize", "merge", "contradiction", "scoreBatch", "abstract"]);

    // keep_newer 删掉了编号小的公司条目，剩沟通条目 + 新条目
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      content: "大哥偏好简洁的中文沟通",
      tags: ["沟通"],
      score: 9,
      sourceFragments: ["f2"],
      abstract: "沟通偏好",
      overview: "偏好简洁的中文沟通",
    });
    expect(out[1]).toMatchObject({
      content: "大哥常驻深圳南山区办公室办公",
      tags: ["地点"],
      score: 3,
      sourceFragments: [],
      abstract: "常驻深圳",
    });

    for (const m of out) {
      expect(typeof m.id).toBe("string");
      expect(m.embedding).toHaveLength(1024);
      expect(m.embedding.every(v => v === 0)).toBe(true); // 无 embeddingService → 零向量占位
      expect(m.createdAt).toEqual(expect.any(Number));
      expect(m.updatedAt).toEqual(expect.any(Number));
    }

    // 事件日志打点
    expect(logger.consolidateStart).toHaveBeenCalledWith(expect.any(Number), 2);
    expect(logger.consolidateStep).toHaveBeenCalledWith("merge", expect.any(Number), "input=2 → output=3");
    expect(logger.consolidateStep).toHaveBeenCalledWith("contradiction", expect.any(Number), "input=3 → output=2");
    expect(logger.consolidateStep).toHaveBeenCalledWith("dedup", expect.any(Number), "input=2 → output=2");
    expect(logger.consolidateStep).toHaveBeenCalledWith("score", expect.any(Number), "input=2 → output=2");
    expect(logger.consolidateEnd).toHaveBeenCalledWith(expect.any(Number), 2, 2, expect.any(Number));

    // 碎片带 [来源] [F编号] 前缀进 prompt
    expect(llm.complete.mock.calls[0][0]).toContain("[user] [F1] 大哥把公司搬到了深圳南山区科技园");
  });

  it("覆盖率补漏：首轮没覆盖到的碎片会单独再问一轮，并标上来源", async () => {
    const llm = makeLlm({
      summarize: () => entries([{ content: "大哥把公司搬到了深圳南山区科技园", sourceIds: ["F1"] }]),
      summarize_topup: () => entries([{ content: "大哥每周三开项目复盘会", sourceIds: ["F1"] }]),
      merge: () => entries([]),
      contradiction: () => "{}",
      scoreBatch: () => "{}",
      abstract: () => "{}",
    });
    const svc = new DreamingService(llm as any);

    const out = await svc.consolidate([frag("f1", "公司搬到深圳"), frag("f2", "每周三复盘会")], []);

    expect(opsOf(llm)).toContain("summarize_topup");
    // 补漏轮的 prompt 只带没覆盖的那条碎片，且重新编号为 F1
    const topUpPrompt = llm.complete.mock.calls[1][0] as string;
    expect(topUpPrompt).toContain("每周三复盘会");
    expect(topUpPrompt).not.toContain("公司搬到深圳");
    // 两条记忆分别溯源到 f1、f2
    expect(out.flatMap(m => m.sourceFragments).sort()).toEqual(["f1", "f2"]);
  });

  it("覆盖率补漏：模型完全没给 sourceIds 时不额外再问（覆盖情况未知，不当作全丢）", async () => {
    const llm = makeLlm({
      summarize: () => entries([{ content: "一条记忆" }]),
      merge: () => entries([{ content: "一条记忆" }]),
      contradiction: () => "{}",
      scoreBatch: () => "{}",
      abstract: () => "{}",
    });
    const svc = new DreamingService(llm as any);
    await svc.consolidate([frag("f1", "a"), frag("f2", "b")], []);
    expect(opsOf(llm)).not.toContain("summarize_topup");
  });

  it("评分：按 [序号] 匹配，缺失时回退内容键，越界被夹到 0..10", async () => {
    const contents = ["大哥的公司搬到了深圳南山区科技园", "大哥偏好简洁的中文沟通", "大哥常驻深圳南山区办公室办公"];
    const llm = makeLlm({
      summarize: () => entries(contents.map(c => ({ content: c }))),
      merge: () => entries(contents.map(c => ({ content: c }))),
      contradiction: () => "{}",
      scoreBatch: () => JSON.stringify({ scores: { "[0]": 99, "[1]": -5, [contents[2]]: 8 } }),
      abstract: () => "{}",
    });
    const svc = new DreamingService(llm as any);

    const out = await svc.consolidate([frag("f1", "a"), frag("f2", "b"), frag("f3", "c")], []);
    expect(out.map(m => m.score)).toEqual([10, 0, 8]);
  });
});

describe("矛盾处理分支（经 consolidate 驱动）", () => {
  const contents = ["数据库主库用的是 PostgreSQL", "数据库其实换成了 MySQL"];

  function twoMemoryLlm(contradiction: string, summarizeContents: string[] = contents) {
    return makeLlm({
      summarize: () => entries(summarizeContents.map(c => ({ content: c }))),
      merge: () => entries(summarizeContents.map(c => ({ content: c }))),
      contradiction: () => contradiction,
      scoreBatch: () => "{}",
      abstract: () => "{}",
    });
  }

  it("keep_both：内容不同时把旧条目内容写进冲突说明", async () => {
    const llm = twoMemoryLlm(JSON.stringify({
      contradictions: [{ index1: 0, index2: 1, resolution: "keep_both", reason: "说法不一" }],
      removed: [],
      retained: [0, 1],
    }));
    const svc = new DreamingService(llm as any);
    const out = await svc.consolidate([frag("f1", "a"), frag("f2", "b")], []);

    expect(out).toHaveLength(2);
    expect(out[1].content).toBe(`${contents[1]}\n（冲突说明：旧条目含不同信息：${contents[0]}）`);
  });

  it("keep_both：内容相同时用 LLM 给的 reason", async () => {
    const same = "大哥的公司搬到了深圳南山区科技园";
    const llm = twoMemoryLlm(JSON.stringify({
      contradictions: [{ index1: 0, index2: 1, resolution: "keep_both", reason: "口径不一" }],
    }), [same, same]);
    const svc = new DreamingService(llm as any);
    const out = await svc.consolidate([frag("f1", "a"), frag("f2", "b")], []);

    expect(out).toHaveLength(2);
    expect(out[1].content).toBe(`${same}\n（冲突说明：口径不一）`);
  });

  it("removed 列表兜底删除；越界/非法编号、未知 resolution 都被忽略", async () => {
    const llm = twoMemoryLlm(JSON.stringify({
      contradictions: [
        { index1: 0, index2: 9, resolution: "keep_newer" },
        { index1: -1, index2: 0, resolution: "keep_newer" },
        { index1: "x", index2: 0, resolution: "keep_newer" },
        { index1: 0, index2: 1, resolution: "delete_both" },
      ],
      removed: [1, 7],
      retained: [0],
    }));
    const svc = new DreamingService(llm as any);
    const out = await svc.consolidate([frag("f1", "a"), frag("f2", "b")], []);

    expect(out).toHaveLength(1);
    expect(out[0].content).toBe(contents[0]);
  });

  it("矛盾检测返回不可解析文本 → 原样保留两条", async () => {
    const llm = twoMemoryLlm("模型这次没按格式返回");
    const svc = new DreamingService(llm as any);
    const out = await svc.consolidate([frag("f1", "a"), frag("f2", "b")], []);

    expect(out.map(m => m.content)).toEqual(contents);
  });
});

describe("去重（dedup）", () => {
  it("embedding 相似度 > 0.85 的不同内容只保留先出现的那条", async () => {
    const llm = makeLlm({
      summarize: () => entries([
        { content: "大哥的公司搬到了深圳南山区科技园" },
        { content: "大哥公司在深圳南山区" },
        { content: "大哥偏好简洁的中文沟通" },
      ]),
      merge: () => entries([
        { content: "大哥的公司搬到了深圳南山区科技园" },
        { content: "大哥公司在深圳南山区" },
        { content: "大哥偏好简洁的中文沟通" },
      ]),
      contradiction: () => "{}",
      scoreBatch: () => "{}",
      abstract: () => "{}",
    });
    const emb = makeEmbedding(t =>
      t.includes("公司") ? [1, 0, 0, 0] : t.includes("沟通") ? [0, 1, 0, 0] : [0, 0, 1, 0]
    );
    const svc = new DreamingService(llm as any, emb as any);

    const out = await svc.consolidate([frag("f1", "a"), frag("f2", "b")], []);

    expect(out.map(m => m.content)).toEqual([
      "大哥的公司搬到了深圳南山区科技园",
      "大哥偏好简洁的中文沟通",
    ]);
    // 分数缺失时默认 5
    expect(out.map(m => m.score)).toEqual([5, 5]);
    // 摘要阶段批量 embedding 一次；merge/contradiction 时向量都非零，不再批量补
    expect(emb.embedBatch).toHaveBeenCalledTimes(1);
    expect(emb.embedBatch).toHaveBeenCalledWith(
      ["大哥的公司搬到了深圳南山区科技园", "大哥公司在深圳南山区", "大哥偏好简洁的中文沟通"],
      10,
      500
    );
  });

  it("内容完全相同的两条会被去重", async () => {
    const same = "大哥的公司搬到了深圳南山区科技园";
    const llm = makeLlm({
      summarize: () => entries([{ content: same }, { content: same }]),
      merge: () => entries([{ content: same }, { content: same }]),
      contradiction: () => "{}",
      scoreBatch: () => "{}",
      abstract: () => "{}",
    });
    const emb = makeEmbedding(() => [1, 0, 0, 0]);
    const svc = new DreamingService(llm as any, emb as any);

    const out = await svc.consolidate([frag("f1", "a"), frag("f2", "b")], []);
    expect(out).toHaveLength(1);
  });
});

describe("合并（merge）", () => {
  it("LLM 改写后的条目走「相似但不同」分支：新 id、来源并集只含真实碎片、用新 embedding", async () => {
    const merged = "大哥的公司在南山区科技园（含研发团队）";
    const llm = makeLlm({
      summarize: () => entries([{ content: "大哥的公司在南山区科技园" }]),
      merge: () => entries([{ content: merged, sourceIds: ["f-llm"] }]),
      contradiction: () => "{}",
      scoreBatch: () => "{}",
      abstract: () => "{}",
    });
    // 摘要向量与合并后向量相似度约 0.95：高于 0.5、低于 0.99
    const emb = makeEmbedding(t => (t.includes("研发团队") ? [1, 0.5, 0, 0] : [1, 1, 0, 0]));
    const svc = new DreamingService(llm as any, emb as any);

    const out = await svc.consolidate([frag("f1", "a")], []);

    expect(out).toHaveLength(1);
    expect(out[0].content).toBe(merged);
    expect(out[0].sourceFragments).toEqual(["f1"]);
    expect(out[0].embedding).toEqual([1, 0.5, 0, 0]);
  });

  it("LLM 在 merge 里省略的输入记忆原样保留", async () => {
    const llm = makeLlm({
      summarize: () => entries([
        { content: "大哥的公司搬到了深圳南山区科技园" },
        { content: "大哥偏好简洁的中文沟通" },
      ]),
      merge: () => entries([{ content: "大哥的公司搬到了深圳南山区科技园" }]),
      contradiction: () => "{}",
      scoreBatch: () => "{}",
      abstract: () => "{}",
    });
    const svc = new DreamingService(llm as any);

    const out = await svc.consolidate([frag("f1", "a"), frag("f2", "b")], []);

    expect(out.map(m => m.content)).toEqual([
      "大哥的公司搬到了深圳南山区科技园",
      "大哥偏好简洁的中文沟通",
    ]);
    // 被省略的那条保留 summarize 阶段分配的来源
    expect(out[1].sourceFragments).toEqual(["f2"]);
  });

  it("相似条目在匹配成功后取新 embedding 失败 → 回退用原记忆的 embedding", async () => {
    const merged = "大哥的公司在南山区科技园（补充研发团队）";
    const llm = makeLlm({
      summarize: () => entries([{ content: "大哥的公司在南山区科技园" }]),
      merge: () => entries([{ content: merged }]),
      contradiction: () => "{}",
      scoreBatch: () => "{}",
      abstract: () => "{}",
    });
    const embed = jest.fn()
      .mockResolvedValueOnce([1, 1, 0])   // 匹配阶段：相似度 0.707，命中同一条
      .mockRejectedValueOnce(new Error("embed fail")); // 改写条目重新取向量时失败
    const embeddingService = {
      embed,
      embedBatch: jest.fn(async (texts: string[]) => texts.map(() => [2, 0, 0])),
    };
    const svc = new DreamingService(llm as any, embeddingService as any);

    const out = await svc.consolidate([frag("f1", "a")], []);

    expect(out).toHaveLength(1);
    expect(out[0].content).toBe(merged);
    expect(out[0].embedding).toEqual([2, 0, 0]); // 回退到 matched.embedding
    expect(embed).toHaveBeenCalledTimes(2);
  });
});
