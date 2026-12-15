import { DreamingService } from "../../src/dreaming/consolidate";
import { Memory } from "../../src/data/memory";

function mem(partial: Partial<Memory> & { id: string; content: string }): Memory {
  return {
    embedding: new Array(8).fill(0),
    score: 5,
    tags: [],
    createdAt: Date.now() - 10 * 86400_000, // 默认「旧」记忆：超过 3 天的最低年龄
    updatedAt: Date.now(),
    sourceFragments: [],
    ...partial,
  } as Memory;
}

/** 8 维单位向量，前 dim 个分量相同 → 相似度可控 */
function vec(seed: number): number[] {
  const v = new Array(8).fill(0);
  v[0] = seed;
  v[1] = 1;
  return v;
}

describe("resolveSuperseded", () => {
  it("LLM 判定 superseded 时返回旧记忆 id", async () => {
    const llm = {
      complete: jest.fn().mockResolvedValue(JSON.stringify({
        pairs: [{ index: 0, verdict: "superseded", attribute: "公司地址", old_value: "北京", new_value: "深圳", reason: "搬家了" }],
      })),
    };
    const svc = new DreamingService(llm as any);

    const oldMem = mem({ id: "old-1", content: "公司在北京", embedding: vec(1) });
    const newMem = mem({ id: "new-1", content: "公司搬到深圳了", embedding: vec(1) });

    const out = await svc.resolveSuperseded([newMem], [oldMem]);
    expect(out).toEqual([{ id: "old-1", reason: "公司地址: 北京 → 深圳（搬家了）" }]);
    expect(llm.complete).toHaveBeenCalledTimes(1);
  });

  it("complement / conflict 一律不标失效", async () => {
    const llm = {
      complete: jest.fn().mockResolvedValue(JSON.stringify({
        pairs: [
          { index: 0, verdict: "complement" },
          { index: 1, verdict: "conflict" },
        ],
      })),
    };
    const svc = new DreamingService(llm as any);

    const old1 = mem({ id: "old-1", content: "A", embedding: vec(1) });
    const old2 = mem({ id: "old-2", content: "B", embedding: vec(2) });
    const new1 = mem({ id: "new-1", content: "A 补充", embedding: vec(1) });
    const new2 = mem({ id: "new-2", content: "B 的说法", embedding: vec(2) });

    expect(await svc.resolveSuperseded([new1, new2], [old1, old2])).toEqual([]);
  });

  it("永久记忆和已失效的记忆不参与配对", async () => {
    const llm = { complete: jest.fn() };
    const svc = new DreamingService(llm as any);

    const pinned = mem({ id: "pinned", content: "公司在北京", embedding: vec(1), isPermanent: true });
    const invalid = mem({ id: "invalid", content: "公司在北京", embedding: vec(1), invalidAt: Date.now() });
    const newMem = mem({ id: "new-1", content: "公司搬到深圳", embedding: vec(1) });

    expect(await svc.resolveSuperseded([newMem], [pinned, invalid])).toEqual([]);
    expect(llm.complete).not.toHaveBeenCalled();
  });

  it("同 id 不配对（就地更新的记忆不该把自己标失效）", async () => {
    const llm = { complete: jest.fn() };
    const svc = new DreamingService(llm as any);

    const same = mem({ id: "same-1", content: "X", embedding: vec(1) });
    expect(await svc.resolveSuperseded([same], [same])).toEqual([]);
    expect(llm.complete).not.toHaveBeenCalled();
  });

  it("太新的旧记忆和对话流水账不配对（防误杀）", async () => {
    const llm = { complete: jest.fn() };
    const svc = new DreamingService(llm as any);

    const fresh = mem({ id: "fresh", content: "公司在北京", embedding: vec(1), createdAt: Date.now() - 3600_000 });
    const log = mem({ id: "log", content: "USER: 已重启。\nASSISTANT: 线上库验证过了……", embedding: vec(1) });
    const newMem = mem({ id: "new-1", content: "公司搬到深圳", embedding: vec(1) });

    expect(await svc.resolveSuperseded([newMem], [fresh, log])).toEqual([]);
    expect(llm.complete).not.toHaveBeenCalled();
  });

  it("相似度不足不配对；Float32Array embedding 也能正确比较", async () => {
    const llm = { complete: jest.fn() };
    const svc = new DreamingService(llm as any);

    const far = mem({ id: "far", content: "完全无关", embedding: (() => {
      const v = new Array(8).fill(0); v[7] = 1; return v;
    })() });
    const newMem = mem({ id: "new-1", content: "X", embedding: vec(1) });
    expect(await svc.resolveSuperseded([newMem], [far])).toEqual([]);
    expect(llm.complete).not.toHaveBeenCalled();

    // Float32Array 与 number[] 混用
    const llm2 = {
      complete: jest.fn().mockResolvedValue(JSON.stringify({
        pairs: [{ index: 0, verdict: "superseded", attribute: "说法", old_value: "旧", new_value: "新" }],
      })),
    };
    const svc2 = new DreamingService(llm2 as any);
    const oldF32 = mem({ id: "old-f32", content: "旧", embedding: new Float32Array(vec(1)) as any });
    const newArr = mem({ id: "new-arr", content: "新", embedding: vec(1) });
    const out = await svc2.resolveSuperseded([newArr], [oldF32]);
    expect(out.map(o => o.id)).toEqual(["old-f32"]);
  });

  it("superseded 但没写清属性/新旧值 → 不标失效", async () => {
    const llm = {
      complete: jest.fn().mockResolvedValue(JSON.stringify({
        pairs: [
          { index: 0, verdict: "superseded", reason: "感觉不对" },
          { index: 1, verdict: "superseded", attribute: "地址", old_value: "北京" }, // 缺 new_value
        ],
      })),
    };
    const svc = new DreamingService(llm as any);
    const old1 = mem({ id: "old-1", content: "A", embedding: vec(1) });
    const old2 = mem({ id: "old-2", content: "B", embedding: vec(2) });
    const new1 = mem({ id: "new-1", content: "A2", embedding: vec(1) });
    const new2 = mem({ id: "new-2", content: "B2", embedding: vec(2) });
    expect(await svc.resolveSuperseded([new1, new2], [old1, old2])).toEqual([]);
  });

  it("单轮最多失效 maxInvalidations 条", async () => {
    const pairs = Array.from({ length: 8 }, (_, i) => ({
      index: i, verdict: "superseded", attribute: "状态", old_value: "旧", new_value: "新",
    }));
    const llm = { complete: jest.fn().mockResolvedValue(JSON.stringify({ pairs })) };
    const svc = new DreamingService(llm as any);
    const olds = Array.from({ length: 8 }, (_, i) => mem({ id: `old-${i}`, content: `O${i}`, embedding: vec(i + 1) }));
    const news = Array.from({ length: 8 }, (_, i) => mem({ id: `new-${i}`, content: `N${i}`, embedding: vec(i + 1) }));
    const out = await svc.resolveSuperseded(news, olds);
    expect(out.length).toBe(5); // 默认上限
  });
});
