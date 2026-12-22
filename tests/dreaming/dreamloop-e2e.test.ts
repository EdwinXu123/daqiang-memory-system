/**
 * 集成测试：DreamLoop 端到端（真 LanceDB 存储 + 假 LLM 服务层）
 *
 * 盯的是做梦主管线本身：批次循环、cursor/checkpoint、markDreamed、
 * L2 内容查重、失败不推进 cursor、失败冷却期。
 * LLM 相关的多步流程（summarize/merge/score…）在 consolidate 里单独测，
 * 这里用假的 DreamingService 返回值，避免测试依赖 prompt 措辞。
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LanceDBClient } from "../../src/data/lancedb";
import { FragmentStore } from "../../src/data/fragments";
import { MemoryStore } from "../../src/data/memory-store";
import { ArchiveStore } from "../../src/data/archive";
import { DreamLoop } from "../../src/dreaming/dreamloop";
import { SynapsePruner } from "../../src/dreaming/pruner";
import type { Memory } from "../../src/data/memory";

describe("DreamLoop 端到端 - Integration", () => {
  let tmp: string;
  let db: LanceDBClient;
  let fragmentStore: FragmentStore;
  let memoryStore: MemoryStore;
  let archiveStore: ArchiveStore;

  const EMB = new Array(1024).fill(0).map((_, i) => (i === 0 ? 1 : 0));

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dreamloop-e2e-"));
    fs.mkdirSync(path.join(tmp, "db"), { recursive: true });
    db = new LanceDBClient({ dbPath: path.join(tmp, "db") });
    await db.connect();
    await db.init();
    fragmentStore = new FragmentStore(db);
    memoryStore = new MemoryStore(db);
    archiveStore = new ArchiveStore(db);
  });

  afterEach(async () => {
    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const addFrag = (content: string) => fragmentStore.add({
    content,
    embedding: EMB,
    sessionId: "s1",
    from: "user",
    timestamp: Date.now(),
    tags: [],
  });

  const mem = (id: string, content: string, sourceFragments: string[] = []): Memory => ({
    id,
    content,
    embedding: EMB,
    score: 6,
    tags: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sourceFragments,
  });

  function makeLoop(consolidate: () => Promise<Memory[]>) {
    const dreamingService = {
      consolidate: jest.fn(consolidate),
      resolveSuperseded: jest.fn(async () => []),
    };
    const signalStore = { getSignalStatsBatch: jest.fn(async () => new Map()) };
    const loop = new DreamLoop(
      fragmentStore,
      memoryStore,
      archiveStore,
      dreamingService as any,
      new SynapsePruner(),
      signalStore as any,
      {
        scheduledMode: "off",
        batchSize: 50,
        batchIntervalMs: 0,
        maxMemoryTextLines: 200,
        memoryMdPath: path.join(tmp, "MEMORY.md"),
        dataDir: tmp,
        ttlDays: 180,
      }
    );
    return { loop, dreamingService, signalStore };
  }

  it("正常一批：碎片标已做梦、记忆入 L2、checkpoint 清掉", async () => {
    const f1 = await addFrag("大哥把网盘部署在腾讯云东京");
    const f2 = await addFrag("大哥要求回答简洁");
    const { loop } = makeLoop(async () => [mem("m-new", "网盘部署在腾讯云东京，回答要简洁", [f1, f2])]);

    const res = await loop.run(true);

    expect(res.triggered).toBe(true);
    expect(res.processedFragments).toBe(2);
    expect(res.added).toBe(1);
    expect((await fragmentStore.getById(f1))!.isDreamed).toBe(true);
    expect((await fragmentStore.getById(f2))!.isDreamed).toBe(true);
    expect((await memoryStore.getAll()).map(m => m.content)).toContain("网盘部署在腾讯云东京，回答要简洁");
    expect(fs.existsSync(path.join(tmp, ".dream_checkpoint"))).toBe(false);
    loop.close();
  });

  it("L2 已有一模一样的内容：不重复写，但碎片照样算处理完", async () => {
    await memoryStore.add({
      content: "大哥把网盘部署在腾讯云东京",
      embedding: EMB,
      score: 5,
    });
    const f1 = await addFrag("大哥把网盘部署在腾讯云东京");
    const { loop } = makeLoop(async () => [mem("m-dup", "大哥把网盘部署在腾讯云东京", [f1])]);

    const res = await loop.run(true);

    expect(res.added).toBe(0);
    expect((await fragmentStore.getById(f1))!.isDreamed).toBe(true);
    // 只留原来那一条
    const all = await memoryStore.getAll();
    expect(all.filter(m => m.content === "大哥把网盘部署在腾讯云东京")).toHaveLength(1);
    loop.close();
  });

  it("处理失败：不标已做梦、不推进 cursor，下一轮能重试成功", async () => {
    const f1 = await addFrag("失败一次也要能重试");
    let fail = true;
    const { loop } = makeLoop(async () => {
      if (fail) throw new Error("LLM 超时");
      return [mem("m-ok", "重试后成功", [f1])];
    });

    const res1 = await loop.run(true);
    expect(res1.processedFragments).toBe(0);
    const after1 = await fragmentStore.getById(f1);
    expect(after1!.isDreamed).toBe(false);
    expect(after1!.isFailed).toBe(false);
    // 失败必须记一次冷却（否则毒批次每轮都排最前、后面全饿死）
    expect(after1!.dreamAttempts).toBe(1);
    expect(after1!.dreamRetryAfter).toBeGreaterThan(Date.now());

    fail = false;
    await fragmentStore.resetDreamTags([f1]); // 跳过冷却，模拟冷却过期
    const res2 = await loop.run(true);
    expect(res2.processedFragments).toBe(1);
    expect(res2.added).toBe(1);
    expect((await fragmentStore.getById(f1))!.isDreamed).toBe(true);
    loop.close();
  });

  it("失败冷却期内不会被取到，冷却过后才重新做梦", async () => {
    const f1 = await addFrag("冷却期集成");
    await fragmentStore.markFailed([f1]); // 连续第 1 次失败 → 冷却 1 天

    const { loop, dreamingService } = makeLoop(async () => [mem("m-cold", "冷却后处理", [f1])]);
    const res1 = await loop.run(true);
    expect(res1.processedFragments).toBe(0);
    expect(dreamingService.consolidate).not.toHaveBeenCalled();

    // 模拟冷却期已过
    const table: any = await db.getFragmentsTable();
    await table.update({ where: `id = '${f1}'`, values: { dream_retry_after: 0 } });

    const res2 = await loop.run(true);
    expect(res2.processedFragments).toBe(1);
    expect((await fragmentStore.getById(f1))!.isDreamed).toBe(true);
    loop.close();
  });
});
