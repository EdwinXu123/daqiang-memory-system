/**
 * 两个提示词修复的回归测试：
 * 1. merge 带输入编号时按编号配对（不依赖改写后的内容相似度）
 * 2. contradiction 的编号按时间从旧到新（keep_newer 才真的是「留新的」）
 */

import { DreamingService, clip } from "../../src/dreaming/consolidate";
import { Memory } from "../../src/data/memory";

function mem(over: Partial<Memory> & { id: string; content: string }): Memory {
  return {
    embedding: new Array(1024).fill(0.1),
    score: 5,
    tags: [],
    createdAt: 1000,
    updatedAt: 1000,
    sourceFragments: [],
    ...over,
  } as Memory;
}

function makeLlm(responses: Record<string, (prompt: string) => string>) {
  return {
    complete: jest.fn(async (prompt: string, op: string) => {
      const fn = responses[op];
      if (!fn) throw new Error(`unexpected op ${op}`);
      return fn(prompt);
    }),
  };
}

describe("merge 按输入编号配对", () => {
  it("LLM 返回 indices 时按编号合并，不再靠内容/向量相似度回对", async () => {
    const llm = makeLlm({
      merge: () =>
        JSON.stringify({
          // 内容被完全改写（和任何输入都不相似），只能靠 indices 知道它合并了 [0] 和 [1]
          entries: [
            { indices: [0, 1], content: "大哥把办公室从北京搬到深圳南山区，同时公司主体也迁过去了", tags: ["地点"] },
            { indices: [2], content: "大哥偏好简洁的中文沟通", tags: ["沟通"] },
          ],
        }),
    });
    const svc = new DreamingService(llm as any);

    const out: Memory[] = await (svc as any).mergeMemories([
      mem({ id: "m0", content: "大哥的公司搬到了深圳南山区科技园", score: 3, tags: ["公司"], sourceFragments: ["f1"] }),
      mem({ id: "m1", content: "大哥的办公室从北京迁到深圳", score: 7, tags: ["地点"], sourceFragments: ["f2"] }),
      mem({ id: "m2", content: "大哥偏好简洁的中文沟通", score: 6, tags: ["沟通"], sourceFragments: ["f3"] }),
    ]);

    expect(out).toHaveLength(2);
    const merged = out.find(m => m.content.includes("搬到深圳"))!;
    expect(merged.score).toBe(7); // 取被合并条目里的最高分
    expect(merged.tags).toEqual(expect.arrayContaining(["地点", "公司"]));
    expect(merged.sourceFragments).toEqual(expect.arrayContaining(["f1", "f2"]));
    // 未合并的那条保留原 id
    expect(out.find(m => m.content.includes("简洁的中文沟通"))!.id).toBe("m2");
  });

  it("没给 indices（旧格式/解析兜底）时仍退回向量匹配路径", async () => {
    const llm = makeLlm({
      merge: () => JSON.stringify({ entries: [{ content: "大哥偏好简洁的中文沟通，不喜欢客套" }] }),
    });
    const svc = new DreamingService(llm as any);

    const out: Memory[] = await (svc as any).mergeMemories([
      mem({ id: "m0", content: "大哥偏好简洁的中文沟通" }),
    ]);

    // 无 embedding 服务时相似度算不出来 → 当成全新条目，但不会丢输入
    expect(out).toHaveLength(2);
    expect(out.some(m => m.id === "m0")).toBe(true);
  });
});

describe("摘要长度校验", () => {
  it("clip：超长时在标点处截断，不拦腰砍", () => {
    const long = "大哥要求把腾讯云东京 VPS 上的 qzpan 网盘从 frpc 隧道改成 nginx 反代，端口 8443，2026-12-15 已完成";
    const out = clip(long, 30);
    expect(out.length).toBeLessThanOrEqual(30);
    expect(out.endsWith("，")).toBe(false);
  });

  it("generateSummaries：超长摘要被夹到 30/100 字，空摘要用原文兜底", async () => {
    const llm = makeLlm({
      abstract: () => JSON.stringify({ summaries: [{ abstract: "很长的摘要".repeat(10), overview: "" }] }),
    });
    const svc = new DreamingService(llm as any);

    const out: Memory[] = await (svc as any).generateSummaries([
      mem({ id: "m1", content: "大哥要求把备份脚本放到 /Users/edwin/Project/bin 目录下并加执行权限" }),
    ]);

    expect(out[0].abstract!.length).toBeLessThanOrEqual(30);
    expect(out[0].overview!.length).toBeGreaterThan(0);
    expect(out[0].overview!.length).toBeLessThanOrEqual(100);
  });
});

describe("contradiction 编号按时间从旧到新", () => {
  it("输入顺序是新的在前时，keep_newer 仍然删掉旧的", async () => {
    const llm = makeLlm({
      // 编号 0 = 最旧，1 = 最新；模型说这两条是同一件事的两种说法
      contradiction: () =>
        JSON.stringify({
          contradictions: [{ index1: 0, index2: 1, resolution: "keep_newer", reason: "同一件事" }],
          removed: [],
          retained: [],
        }),
    });
    const svc = new DreamingService(llm as any);

    // 故意把「新」的放在数组第一个
    const newer = mem({ id: "m-new", content: "部署机器是腾讯云东京 VPS", createdAt: 2000 });
    const older = mem({ id: "m-old", content: "部署机器是公司 Windows PC", createdAt: 1000 });

    const out = await (svc as any).resolveContradictions([newer, older]);

    expect(out.map((m: Memory) => m.id)).toEqual(["m-new"]);
  });

  it("传给 prompt 的编号顺序是旧→新，与入参顺序无关", async () => {
    let seenPrompt = "";
    const llm = makeLlm({
      contradiction: (prompt: string) => {
        seenPrompt = prompt;
        return "{}";
      },
    });
    const svc = new DreamingService(llm as any);

    await (svc as any).resolveContradictions([
      mem({ id: "b", content: "第二条内容", createdAt: 3000 }),
      mem({ id: "a", content: "第一条内容", createdAt: 1000 }),
      mem({ id: "c", content: "第三条内容", createdAt: 2000 }),
    ]);

    const i1 = seenPrompt.indexOf("[0] 第一条内容");
    const i2 = seenPrompt.indexOf("[1] 第三条内容");
    const i3 = seenPrompt.indexOf("[2] 第二条内容");
    expect(i1).toBeGreaterThan(-1);
    expect(i1).toBeLessThan(i2);
    expect(i2).toBeLessThan(i3);
  });
});

describe("summarize 的来源标注支持 F 编号", () => {
  const ids = ["frag-a", "frag-b", "frag-c"];

  it("F 编号映射成真实碎片 id，编造的编号/ID 被丢掉", () => {
    const svc = new DreamingService({} as any);
    const entries = svc.parseMemoryEntries(
      JSON.stringify({
        entries: [
          { content: "大哥把记忆系统迁到了新目录", tags: [], sourceIds: ["F1", "F3", "F9", "made-up-id"] },
        ],
      }),
      ids
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].sourceIds).toEqual(["frag-a", "frag-c"]);
  });

  it("真实 id 和 #编号 混用也能解析，且去重", () => {
    const svc = new DreamingService({} as any);
    const entries = svc.parseMemoryEntries(
      JSON.stringify({
        entries: [
          { content: "大哥偏好简洁的中文沟通", tags: [], sourceIds: ["frag-b", "#2", "F2"] },
        ],
      }),
      ids
    );
    expect(entries[0].sourceIds).toEqual(["frag-b"]);
  });
});
