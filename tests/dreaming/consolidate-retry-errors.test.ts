import { DreamingService } from "../../src/dreaming/consolidate";
import { Fragment } from "../../src/data/fragments";

/**
 * summarize 零产出重试 + 各阶段错误分支。
 * 断言严格照源码实际行为：只有 generateSummaries 吞异常，其余阶段直接向上抛。
 */

function frag(id: string): Fragment {
  return {
    id,
    content: `碎片内容 ${id}`,
    embedding: [],
    sessionId: "s-1",
    from: "user",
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

function entries(list: Array<Record<string, unknown>>): string {
  return JSON.stringify({ entries: list });
}

function makeLlm(handlers: Record<string, () => string>) {
  const complete = jest.fn(async (_prompt: string, op = "") => {
    const handler = handlers[op];
    if (!handler) return "{}";
    return handler();
  });
  return { complete };
}

function opsOf(llm: { complete: jest.Mock }): string[] {
  return llm.complete.mock.calls.map(c => c[1] as string);
}

describe("summarize 零产出重试", () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it("第一次坏 JSON、第二次合法 → 追加严格 JSON 提醒重试并最终有结果", async () => {
    const llm = makeLlm({
      summarize: () => "这次完全不是 JSON",
      summarize_retry1: () => entries([{ content: "大哥的公司搬到了深圳南山区科技园", tags: ["公司"] }]),
    });
    const svc = new DreamingService(llm as any);

    const out = await svc.consolidate([frag("f1")], []);

    expect(out).toHaveLength(1);
    expect(out[0].content).toBe("大哥的公司搬到了深圳南山区科技园");
    expect(out[0].tags).toEqual(["公司"]);
    // 重试 prompt 里带上了「只输出合法 JSON」的强化提醒
    const retryPrompt = llm.complete.mock.calls[1][0] as string;
    expect(retryPrompt).toContain("【重要】");
    expect(retryPrompt).toContain('"entries"');
    // 恢复后不再重试第二次
    expect(opsOf(llm)).toEqual(["summarize", "summarize_retry1", "merge", "scoreBatch", "abstract"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("连续 3 次坏 JSON → 返回空数组，不崩溃（dreamloop 的零产出守卫负责 park）", async () => {
    const llm = makeLlm({
      summarize: () => "坏输出",
      summarize_retry1: () => "还是坏输出",
      summarize_retry2: () => '{"entries": []}',
    });
    const svc = new DreamingService(llm as any);

    await expect(svc.consolidate([frag("f1")], [])).resolves.toEqual([]);

    // 只重试 2 次（最多 3 次调用），后续阶段因为空数组直接短路，不再调 LLM
    expect(opsOf(llm)).toEqual(["summarize", "summarize_retry1", "summarize_retry2"]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("合法 JSON 但 entries 为空也触发重试", async () => {
    const llm = makeLlm({
      summarize: () => '{"entries": []}',
      summarize_retry1: () => entries([{ content: "大哥偏好简洁的中文沟通" }]),
    });
    const svc = new DreamingService(llm as any);

    const out = await svc.consolidate([frag("f1")], []);
    expect(out.map(m => m.content)).toEqual(["大哥偏好简洁的中文沟通"]);
    expect(opsOf(llm)).toContain("summarize_retry1");
  });
});

describe("错误分支", () => {
  it("summarize 阶段 LLM 抛错 → consolidate 直接 reject", async () => {
    const llm = { complete: jest.fn(async () => { throw new Error("summarize boom"); }) };
    const svc = new DreamingService(llm as any);
    await expect(svc.consolidate([frag("f1")], [])).rejects.toThrow("summarize boom");
  });

  it("merge 阶段 LLM 抛错 → consolidate 直接 reject", async () => {
    const llm = makeLlm({
      summarize: () => entries([{ content: "大哥的公司搬到了深圳南山区科技园" }]),
      merge: () => { throw new Error("merge boom"); },
    });
    const svc = new DreamingService(llm as any);
    await expect(svc.consolidate([frag("f1")], [])).rejects.toThrow("merge boom");
  });

  it("contradiction 阶段 LLM 抛错 → consolidate 直接 reject", async () => {
    const both = ["大哥的公司搬到了深圳南山区科技园", "大哥偏好简洁的中文沟通"];
    const llm = makeLlm({
      summarize: () => entries(both.map(c => ({ content: c }))),
      merge: () => entries(both.map(c => ({ content: c }))),
      contradiction: () => { throw new Error("contradiction boom"); },
    });
    const svc = new DreamingService(llm as any);
    await expect(svc.consolidate([frag("f1"), frag("f2")], [])).rejects.toThrow("contradiction boom");
  });

  it("评分阶段 LLM 抛错 → consolidate 直接 reject", async () => {
    const llm = makeLlm({
      summarize: () => entries([{ content: "大哥的公司搬到了深圳南山区科技园" }]),
      merge: () => entries([{ content: "大哥的公司搬到了深圳南山区科技园" }]),
      scoreBatch: () => { throw new Error("score boom"); },
    });
    const svc = new DreamingService(llm as any);
    await expect(svc.consolidate([frag("f1")], [])).rejects.toThrow("score boom");
  });

  it("生成摘要抛错 → 被吞掉，记忆原样返回（无 abstract）并打印错误", async () => {
    const err = jest.spyOn(console, "error").mockImplementation(() => {});
    const llm = makeLlm({
      summarize: () => entries([{ content: "大哥的公司搬到了深圳南山区科技园" }]),
      merge: () => entries([{ content: "大哥的公司搬到了深圳南山区科技园" }]),
      abstract: () => { throw new Error("abstract boom"); },
    });
    const svc = new DreamingService(llm as any);

    const out = await svc.consolidate([frag("f1")], []);

    expect(out).toHaveLength(1);
    expect(out[0].abstract).toBeUndefined();
    expect(out[0].overview).toBeUndefined();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("摘要响应缺部分条目 → 有摘要的写入，缺的保持 undefined", async () => {
    const contents = ["大哥的公司搬到了深圳南山区科技园", "大哥偏好简洁的中文沟通"];
    const llm = makeLlm({
      summarize: () => entries(contents.map(c => ({ content: c }))),
      merge: () => entries(contents.map(c => ({ content: c }))),
      abstract: () => JSON.stringify({ summaries: [{ abstract: "公司迁址", overview: "搬到深圳南山" }] }),
    });
    const svc = new DreamingService(llm as any);

    const out = await svc.consolidate([frag("f1"), frag("f2")], []);
    expect(out[0]).toMatchObject({ abstract: "公司迁址", overview: "搬到深圳南山" });
    expect(out[1].abstract).toBeUndefined();
  });

  it("summarize 里 embedBatch 有失败项（null）→ 抛错中止本轮，不写零向量", async () => {
    const llm = makeLlm({
      summarize: () => entries([{ content: "大哥的公司搬到了深圳南山区科技园" }, { content: "大哥偏好简洁的中文沟通" }]),
    });
    const embeddingService = {
      embed: jest.fn(),
      embedBatch: jest.fn(async (texts: string[]) => texts.map((_, i) => (i === 1 ? null : [1, 0, 0]))),
    };
    const svc = new DreamingService(llm as any, embeddingService as any);

    await expect(svc.consolidate([frag("f1"), frag("f2")], []))
      .rejects.toThrow("第 1 条 embedding 失败，跳过本轮合并写入（下次做梦重试）");
  });

  it("summarize 里 embedBatch 直接抛错 → 原样向上抛", async () => {
    const llm = makeLlm({
      summarize: () => entries([{ content: "大哥的公司搬到了深圳南山区科技园" }]),
    });
    const embeddingService = {
      embed: jest.fn(),
      embedBatch: jest.fn(async () => { throw new Error("embedding down"); }),
    };
    const svc = new DreamingService(llm as any, embeddingService as any);

    await expect(svc.consolidate([frag("f1")], [])).rejects.toThrow("embedding down");
  });

  it("merge 时取 embedding 失败 → 被吞掉不抛错；补不齐的零向量条目原样留下", async () => {
    const rewritten = "大哥的公司在南山区科技园（改写版）";
    const llm = makeLlm({
      summarize: () => entries([{ content: "大哥的公司在南山区科技园" }]),
      merge: () => entries([{ content: rewritten }]),
    });
    const embeddingService = {
      // merge 阶段对改写条目取向量失败
      embed: jest.fn(async (text: string) => {
        if (text.includes("改写版")) throw new Error("embed fail");
        return [9, 0, 0];
      }),
      // 矛盾阶段的补齐也拿不到（返回 null 而不是零向量）
      embedBatch: jest.fn(async (texts: string[]) => texts.map(t => (t.includes("改写版") ? null : [7, 0, 0]))),
    };
    const svc = new DreamingService(llm as any, embeddingService as any);

    const out = await svc.consolidate([frag("f1")], []);

    // 改写条目在前（零向量），未被匹配的原始输入记忆追加在后（有向量）
    expect(out.map(m => m.content)).toEqual([rewritten, "大哥的公司在南山区科技园"]);
    expect(out[0].embedding.every(v => v === 0)).toBe(true);
    expect(out[1].embedding).toEqual([7, 0, 0]);
  });
});

describe("generateSummaries 早退分支（无法从 consolidate 触发，直接调私有方法）", () => {
  it("空数组 → 原样返回且不调 LLM", async () => {
    const llm = makeLlm({});
    const svc = new DreamingService(llm as any);
    await expect((svc as any).generateSummaries([])).resolves.toEqual([]);
    expect(llm.complete).not.toHaveBeenCalled();
  });

  it("记忆都已有 abstract → 原样返回且不调 LLM", async () => {
    const llm = makeLlm({});
    const svc = new DreamingService(llm as any);
    const memories = [{ id: "m1", content: "已有摘要", abstract: "摘要", overview: "概览" }];
    await expect((svc as any).generateSummaries(memories)).resolves.toBe(memories);
    expect(llm.complete).not.toHaveBeenCalled();
  });
});
