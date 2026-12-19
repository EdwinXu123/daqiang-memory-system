/**
 * MemorySystem 门面（src/system.ts）集成测试
 * 真 LanceDB 临时库 + 真存储层；embedding / LLM / 检索层用假对象替换，
 * 只测 system.ts 自己的编排逻辑（不重复测下层）。
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Config } from "../src/config";

// OpenClawLLM 构造时要求这几个环境变量（测试里不会真发请求）
process.env.LLM_API_KEY = "test-key";
process.env.LLM_BASE_URL = "http://127.0.0.1:1/v1";
process.env.LLM_MODEL = "test-model";
delete process.env.FALLBACK_LLM_BASE_URL;
delete process.env.FALLBACK_LLM_MODEL;

import { MemorySystem } from "../src/system";
import { unitEmbedding, makeMemory } from "./helpers";

function makeConfig(dir: string): Config {
  return {
    embedding: { provider: "openai", model: "m", baseURL: "http://127.0.0.1:1/v1", dimension: 1024 },
    retrieval: { topK: 10, vectorWeight: 0.7, keywordWeight: 0.3, mmrLambda: 0.5, useBM25: false },
    dreaming: { scheduledMode: "off", maxMemoryTextLines: 200, scheduledHour: 3, ttlDays: 180 },
    storage: {
      dataDir: path.join(dir, "db"),
      archiveDir: path.join(dir, "archive"),
      memoryMdPath: path.join(dir, "MEMORY.md"),
      lockFilePath: path.join(dir, "dream.lock"),
    },
    llm: { provider: "openclaw", model: "test-model", baseURL: "http://127.0.0.1:1/v1" },
  };
}

describe("MemorySystem 门面 - Integration", () => {
  let dir: string;
  let config: Config;
  let sys: MemorySystem;
  let fakeEmbedding: { embed: jest.Mock };
  let fakeLLM: { complete: jest.Mock };

  const addFragment = (content: string, from = "assistant", extra: any = {}) => (sys as any).fragments.add({
    content,
    embedding: unitEmbedding(0),
    sessionId: "s1",
    from,
    timestamp: Date.now(),
    tags: [],
    ...extra,
  });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-system-test-"));
    fs.mkdirSync(path.join(dir, "db"), { recursive: true });
    config = makeConfig(dir);
    sys = new MemorySystem(config);
    await sys.init();

    fakeEmbedding = { embed: jest.fn(async () => unitEmbedding(2)) };
    fakeLLM = { complete: jest.fn(async () => "大哥把网盘部署在腾讯云东京，要求回答简洁。") };
    (sys as any).embedding = fakeEmbedding;
    (sys as any).llmClient = fakeLLM;
  });

  afterEach(async () => {
    await sys.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe("初始化与状态", () => {
    it("init 幂等，isInitialized/getStatus/getConfig 反映状态", async () => {
      expect(sys.isInitialized()).toBe(true);
      await sys.init(); // 第二次应直接返回
      expect(sys.isInitialized()).toBe(true);
      expect(sys.getStatus().initialized).toBe(true);
      expect(sys.getConfig()).toBe(config);
      expect(sys.getDreamLoop()).toBeDefined();
    });

    it("没 init 就调用会报错", async () => {
      const fresh = new MemorySystem(makeConfig(fs.mkdtempSync(path.join(os.tmpdir(), "mem-fresh-"))));
      await expect(fresh.saveFragment({ content: "x", sessionId: "s", from: "user", timestamp: Date.now() }))
        .rejects.toThrow(/not initialized|未初始化/i);
      await fresh.close();
    });
  });

  describe("saveFragment", () => {
    it("正常写入", async () => {
      const id = await sys.saveFragment({ content: "一条碎片", sessionId: "s1", from: "user", timestamp: Date.now() });
      const frag = await (sys as any).fragments.getById(id);
      expect(frag.content).toBe("一条碎片");
      expect(fakeEmbedding.embed).toHaveBeenCalledWith("一条碎片");
    });

    it("超长内容截断到 2000 字符", async () => {
      const long = "长".repeat(2500);
      const id = await sys.saveFragment({ content: long, sessionId: "s1", from: "user", timestamp: Date.now() });
      const frag = await (sys as any).fragments.getById(id);
      expect(frag.content.length).toBe(2000);
    });
  });

  describe("retrieve 编排", () => {
    function stubRetrieval(results: any[]) {
      (sys as any).retrieval = {
        retrieve: jest.fn(async () => results),
        getLastQueryEmbedding: () => unitEmbedding(2),
        syncBM25Index: jest.fn(async () => {}),
        getLastTrace: () => ({ trace: true }),
      };
    }

    it("返回内容并带 agent；L3 命中恢复回 L2、L4 碎片晋级", async () => {
      // L3 里放一条
      await (sys as any).archives.add({
        id: "arch-1", content: "旧归档内容", embedding: unitEmbedding(3), score: 5, reason: "capacity",
      });
      // L4 里放一条 assistant 碎片
      const fid = await addFragment("L4 碎片：部署细节在东京机器");
      const frag = await (sys as any).fragments.getById(fid);

      stubRetrieval([
        makeMemory("m-1", "L2 正常记忆", { layer: 2, agent: "强子" }),
        { ...makeMemory("arch-1", "旧归档内容", { embedding: unitEmbedding(3) }), layer: 3 },
        { ...frag, layer: 4 },
      ]);

      const out = await sys.retrieve("部署", 5);
      expect(out.map(r => r.content)).toEqual(expect.arrayContaining(["L2 正常记忆", "旧归档内容"]));
      expect(out[0].agent).toBe("强子");

      // L3 已搬回 L2 并从 L3 删除
      expect(await (sys as any).archives.getById("arch-1")).toBeNull();
      expect((await (sys as any).memories.getAll()).map((m: any) => m.content)).toContain("旧归档内容");

      // L4 碎片已晋级并标记 dreamed
      expect((await (sys as any).fragments.getById(fid)).isDreamed).toBe(true);
      expect((await (sys as any).memories.getAll()).map((m: any) => m.content))
        .toContain("大哥把网盘部署在腾讯云东京，要求回答简洁。");
    });

    it("getLastRetrievalTrace 透传", () => {
      stubRetrieval([]);
      expect(sys.getLastRetrievalTrace()).toEqual({ trace: true });
    });
  });

  describe("路 B：promoteFragmentFromLayer4", () => {
    const promote = (frag: any) => (sys as any).promoteFragmentFromLayer4(frag, "");

    it("纯 USER 碎片不晋级、不调 LLM", async () => {
      const fid = await addFragment("用户只问了一句", "user");
      const frag = await (sys as any).fragments.getById(fid);
      await promote(frag);
      expect(fakeLLM.complete).not.toHaveBeenCalled();
      expect((await (sys as any).fragments.getById(fid)).isDreamed).toBe(false);
    });

    it("已失败 / 冷却中的碎片不晋级、不调 LLM", async () => {
      const f1 = await addFragment("失败过的碎片");
      const f2 = await addFragment("冷却中的碎片");
      await (sys as any).fragments.markFailed([f1, f2]);
      // f1 设成永久失败
      const table: any = await (sys as any).db.getFragmentsTable();
      await table.update({ where: `id = '${f1}'`, values: { is_failed: true } });

      await promote(await (sys as any).fragments.getById(f1));
      await promote(await (sys as any).fragments.getById(f2));
      expect(fakeLLM.complete).not.toHaveBeenCalled();
    });

    it("LLM 输出太短/拒绝 → 标失败进冷却，不写 L2", async () => {
      fakeLLM.complete.mockResolvedValueOnce("不行");
      const fid = await addFragment("模型提炼不出来的碎片");
      await promote(await (sys as any).fragments.getById(fid));

      const after = await (sys as any).fragments.getById(fid);
      expect(after.isDreamed).toBe(false);
      expect(after.isFailed).toBe(false);
      expect(after.dreamAttempts).toBe(1);
      expect(after.dreamRetryAfter).toBeGreaterThan(Date.now());
      expect(await (sys as any).memories.count()).toBe(0);
    });

    it("LLM 抛错 → 不晋级也不标失败", async () => {
      fakeLLM.complete.mockRejectedValueOnce(new Error("超时"));
      const fid = await addFragment("LLM 挂了的碎片");
      await promote(await (sys as any).fragments.getById(fid));

      const after = await (sys as any).fragments.getById(fid);
      expect(after.isDreamed).toBe(false);
      expect(after.dreamAttempts).toBe(0);
    });

    it("成功：剥 JSON 外壳后写 L2 并标记 dreamed", async () => {
      fakeLLM.complete.mockResolvedValueOnce('{"核心信息": "大哥偏好用表格汇报数据"}');
      const fid = await addFragment("碎片原文");
      await promote(await (sys as any).fragments.getById(fid));

      expect((await (sys as any).fragments.getById(fid)).isDreamed).toBe(true);
      const all = await (sys as any).memories.getAll();
      expect(all.map((m: any) => m.content)).toContain("大哥偏好用表格汇报数据");
    });

    it("L2 已有相同内容：findDuplicateInLayer2 能认出来（FTS 候选 + 精确比对）", async () => {
      // 小型临时库上 LanceDB 的 FTS 会报内部错误，这里直接给 FTS 候选，测查重判定本身
      (sys as any).db.getMemoryTable = async () => ({
        search: () => ({
          limit: () => ({
            toArray: async () => [{ id: "dup-1", content: "User prefers tables for data reports" }],
          }),
        }),
      });
      const dup = await (sys as any).findDuplicateInLayer2("User prefers tables for data reports");
      expect(dup).toBe("dup-1");
      // 只是相似但不是同一件事 → 不算重复
      expect(await (sys as any).findDuplicateInLayer2("User prefers charts for slide decks")).toBeNull();
    });

    it("查重查询报错时按「不重复」处理，不丢数据", async () => {
      (sys as any).db.getMemoryTable = async () => ({
        search: () => ({ limit: () => ({ toArray: async () => { throw new Error("FTS 坏了"); } }) }),
      });
      expect(await (sys as any).findDuplicateInLayer2("User prefers tables for data reports")).toBeNull();
    });
  });

  describe("dream / redreamAll", () => {
    it("做梦进程在跑时拒绝重复触发", async () => {
      (sys as any).dreamSpawnGuardUntil = Date.now() + 60_000;
      const res = await sys.dream();
      expect(res.triggered).toBe(false);
    });

    it("定时条件不满足时返回 triggered=false", async () => {
      (sys as any).dreamLoop = { shouldTrigger: async () => false, run: jest.fn(), close: jest.fn() };
      const res = await sys.dream();
      expect(res.triggered).toBe(false);
    });

    it("redreamAll：清掉已做梦标记后触发 dream", async () => {
      const fid = await addFragment("已做梦的碎片");
      await (sys as any).fragments.markDreamed([fid]);
      const dreamSpy = jest.fn(async () => ({ triggered: true }));
      (sys as any).dream = dreamSpy;

      const res = await sys.redreamAll();
      expect(res.cleared).toBe(1);
      expect(res.triggered).toBe(true);
      expect(dreamSpy).toHaveBeenCalled();
      expect((await (sys as any).fragments.getById(fid)).isDreamed).toBe(false);
    });
  });

  describe("查询与统计", () => {
    it("getStats 统计各层数量", async () => {
      await addFragment("碎片一");
      await (sys as any).memories.add({ content: "记忆一", embedding: unitEmbedding(5), score: 5 });
      await (sys as any).archives.add({ id: "a-1", content: "归档一", embedding: unitEmbedding(6), score: 5, reason: "capacity" });

      const stats = await sys.getStats();
      expect(stats.fragmentCount).toBe(1);
      expect(stats.memoryCount).toBe(1);
      expect(stats.archiveCount).toBe(1);
      expect(typeof stats.shouldDream).toBe("boolean");
    });

    it("getAllMemories / getAllArchives / getMemoryMarkdown", async () => {
      await (sys as any).memories.add({ content: "记忆一", embedding: unitEmbedding(5), score: 5 });
      expect((await sys.getAllMemories()).length).toBe(1);
      expect((await sys.getAllArchives()).length).toBe(0);
      expect(await sys.getMemoryMarkdown()).toContain("记忆一");
    });

    it("shouldDream 透传 DreamLoop", async () => {
      (sys as any).dreamLoop = { shouldTrigger: async () => true, close: jest.fn() };
      expect(await sys.shouldDream()).toBe(true);
    });

    it("syncBM25Index 在 BM25 关闭时不调检索层", async () => {
      const retrieval = { syncBM25Index: jest.fn() };
      (sys as any).retrieval = retrieval;
      (sys as any).options.enableBM25 = false;
      await sys.syncBM25Index();
      expect(retrieval.syncBM25Index).not.toHaveBeenCalled();
    });
  });

  describe("画像与事件", () => {
    it("画像：facets 查询、状态修改、上下文渲染", async () => {
      const store = (sys as any).profileStore;
      await store.upsertBatch([
        { facetType: "preference", key: "preference/回答风格", value: "喜欢简洁", confidence: 0.9 },
      ]);
      // 新 facet 默认 provisional，手动提升为 active 才进入检索/画像上下文
      const table: any = await (sys as any).db.openTable("profiles");
      await table.update({ where: "true", values: { state: "active" } });
      const facets = await sys.getProfileFacets();
      expect(facets.length).toBeGreaterThan(0);
      expect(await sys.getProfileContext()).toContain("喜欢简洁");

      const key = facets[0].key;
      await sys.setProfileFacetState(key, "forgotten");
      expect(await sys.getProfileContext()).not.toContain("喜欢简洁");
    });

    it("事件：写事件后能查、能搜、能出摘要", async () => {
      const store = (sys as any).eventStore;
      await store.add({ eventType: "fact", content: "大哥的公司搬到了深圳", confidence: 0.8, createdAt: Date.now(), sourceFragmentIds: [] } as any);
      const list = await sys.getEvents("fact");
      expect(list.length).toBe(1);
      expect(await sys.searchEvents("深圳")).not.toHaveLength(0);
      expect(await sys.getEventSummary()).toContain("深圳");
    });

    it("reviewArchivedMemories 未到期时不动作", async () => {
      const res = await sys.reviewArchivedMemories();
      expect(res).toEqual({ due: 0, referenced: 0, renewed: 0 });
    });
  });
});
