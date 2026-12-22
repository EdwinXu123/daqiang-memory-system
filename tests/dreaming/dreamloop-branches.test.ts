/**
 * DreamLoop 分支覆盖：游标/checkpoint、失败批、零产出、锁外保护（时长/连续失败）、
 * 容量治理、失效归档、事件提取、TTL 清理、物理删除。
 *
 * 真实 LanceDB 临时库负责存储相关分支；纯内部保护分支（超时、超量、prompt 截断、
 * 连续查询失败）用最小假 store，避免为了造 45 分钟超时去等真实时间。
 * 事件日志器统一注入 stub：DreamEventLogger 固定写项目 data/ 目录，测试不该碰真实数据。
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { makeTestDb, unitEmbedding, type TestDb } from "../helpers";
import { DreamLoop, type DreamConfig } from "../../src/dreaming/dreamloop";
import { SynapsePruner } from "../../src/dreaming/pruner";
import { FragmentSignalStore } from "../../src/data/fragment-signals";
import { EventStore } from "../../src/data/event-store";
import { ProfileStore } from "../../src/data/profile";
import { CheckpointStore } from "../../src/data/checkpoint";
import type { Memory } from "../../src/data/memory";

const ENV_KEYS = [
  "DREAM_MAX_DURATION_MIN",
  "DREAM_MAX_CONSECUTIVE_FAILURES",
  "DREAM_L2_MAX_COUNT",
  "DREAM_L2_DEMOTE_BATCH",
  "DREAM_INVALID_GRACE_DAYS",
];

function makeStubLogger() {
  return {
    event: jest.fn(),
    batchStart: jest.fn(),
    queryFragments: jest.fn(),
    zeroOutput: jest.fn(),
    batchEnd: jest.fn(),
    l2Skip: jest.fn(),
    l2Add: jest.fn(),
    l2Write: jest.fn(),
    markDreamed: jest.fn(),
    close: jest.fn(),
  };
}

const mem = (id: string, content: string, sourceFragments: string[] = [], over: Partial<Memory> = {}): Memory => ({
  id,
  content,
  embedding: unitEmbedding(0),
  score: 6,
  tags: [],
  createdAt: Date.now(),
  updatedAt: Date.now(),
  sourceFragments,
  ...over,
});

describe("DreamLoop 分支 - 真实 LanceDB", () => {
  let td: TestDb;
  let signalStore: FragmentSignalStore;
  let eventStore: EventStore;
  let profileStore: ProfileStore;
  let logger: ReturnType<typeof makeStubLogger>;
  let envBackup: Record<string, string | undefined>;
  let embIdx: number;

  beforeEach(async () => {
    td = await makeTestDb();
    signalStore = new FragmentSignalStore(td.db);
    eventStore = new EventStore(td.db);
    profileStore = new ProfileStore(td.db);
    logger = makeStubLogger();
    embIdx = 0;
    envBackup = {};
    for (const k of ENV_KEYS) {
      envBackup[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(async () => {
    for (const k of ENV_KEYS) {
      if (envBackup[k] === undefined) delete process.env[k];
      else process.env[k] = envBackup[k];
    }
    jest.restoreAllMocks();
    await td.cleanup();
  });

  const addFrag = (content: string, over: Record<string, unknown> = {}) =>
    td.fragments.add({
      content,
      embedding: unitEmbedding(embIdx++),
      sessionId: "s1",
      from: "user",
      timestamp: Date.now(),
      tags: [],
      ...over,
    });

  const config = (over: Partial<DreamConfig> = {}): DreamConfig => ({
    scheduledMode: "off",
    batchSize: 50,
    batchIntervalMs: 0,
    maxMemoryTextLines: 200,
    memoryMdPath: path.join(td.dir, "MEMORY.md"),
    dataDir: td.dir,
    ttlDays: 180,
    ...over,
  });

  function makeLoop(opts: any = {}) {
    const dreamingService = {
      consolidate: jest.fn(opts.consolidate ?? (async () => [])),
      resolveSuperseded: jest.fn(opts.resolveSuperseded ?? (async () => [])),
    };
    const loop = new DreamLoop(
      td.fragments,
      td.memories,
      td.archive,
      dreamingService as any,
      new SynapsePruner(),
      opts.signalStore ?? signalStore,
      config(opts.config),
      opts.logger ?? logger,
      opts.eventStore,
      opts.profileStore
    );
    return { loop, dreamingService };
  }

  // ---- 触发判断 ----

  it("shouldTrigger：定时模式命中当前小时才触发，updateTriggerConfig 热更新生效", async () => {
    const hourSpy = jest.spyOn(Date.prototype, "getHours").mockReturnValue(5);
    const { loop } = makeLoop({ config: { scheduledMode: "on", scheduledHour: 5 } });
    expect(await loop.shouldTrigger()).toBe(true);

    loop.updateTriggerConfig({ scheduledHour: 6 });
    expect(await loop.shouldTrigger()).toBe(false);

    hourSpy.mockReturnValue(6);
    expect(await loop.shouldTrigger()).toBe(true);
    expect(await loop.shouldTrigger(true)).toBe(true);
  });

  it("run：未到触发时间直接返回，不碰存储", async () => {
    const f1 = await addFrag("不该被处理");
    const { loop, dreamingService } = makeLoop({ consolidate: async () => [] });
    const res = await loop.run(false);
    expect(res).toMatchObject({
      triggered: false,
      pruned: 0,
      demoted: 0,
      added: 0,
      deleted: 0,
      processedFragments: 0,
      memoryLines: 0,
    });
    expect(dreamingService.consolidate).not.toHaveBeenCalled();
    expect((await td.fragments.getById(f1))!.isDreamed).toBe(false);
  });

  // ---- checkpoint / 游标 ----

  it("run(startTimestamp)：强制起始忽略 checkpoint（哪怕 checkpoint 已在很远处）", async () => {
    const f1 = await addFrag("强制起始也要处理");
    new CheckpointStore(td.dir).save({
      lastProcessedTimestamp: Date.now() + 1e9,
      lastProcessedId: "far-away",
      batchCount: 9,
      totalProcessed: 9,
      startedAt: 1,
      updatedAt: 1,
    });
    const { loop, dreamingService } = makeLoop({
      consolidate: async () => [mem("m-force", "强制起始", [f1])],
    });
    const res = await loop.run(true, 0);
    expect(res.processedFragments).toBe(1);
    expect(dreamingService.consolidate).toHaveBeenCalledTimes(1);
  });

  it("run：从 checkpoint 恢复游标/批次/累计数", async () => {
    const f1 = await addFrag("恢复后继续");
    new CheckpointStore(td.dir).save({
      lastProcessedTimestamp: 0,
      lastProcessedId: "prev",
      batchCount: 3,
      totalProcessed: 7,
      startedAt: 1,
      updatedAt: 1,
    });
    const { loop } = makeLoop({ consolidate: async () => [mem("m-resume", "恢复后处理", [f1])] });
    const res = await loop.run(true);
    expect(res.processedFragments).toBe(8);
    expect(res.triggered).toBe(true);
  });

  // ---- 零产出 / 失败批 ----

  it("零产出：推进 cursor 写 checkpoint、碎片保留待重试、留 zero_output 痕迹", async () => {
    const f1 = await addFrag("LLM 崩了也要能重来");
    const saveSpy = jest.spyOn(CheckpointStore.prototype, "save");
    const { loop } = makeLoop({ consolidate: async () => [] });
    const res = await loop.run(true);

    expect(res.processedFragments).toBe(1);
    expect(res.added).toBe(0);
    expect(logger.zeroOutput).toHaveBeenCalledWith(1, expect.any(Number), expect.any(String));
    expect(saveSpy).toHaveBeenCalledWith(
      expect.objectContaining({ lastProcessedId: f1, lastProcessedTimestamp: expect.any(Number) })
    );
    const frag = await td.fragments.getById(f1);
    expect(frag!.isDreamed).toBe(false);
    expect(frag!.isFailed).toBe(false);
  });

  it("零产出后下一轮仍能重试成功（同一轮内不死循环）", async () => {
    const f1 = await addFrag("重试成功");
    let empty = true;
    const { loop, dreamingService } = makeLoop({
      consolidate: async () => (empty ? [] : [mem("m-retry", "第二次成功", [f1])]),
    });
    await loop.run(true);
    expect(dreamingService.consolidate).toHaveBeenCalledTimes(1);
    // 零产出也要记一次冷却，避免同一批每轮抢占
    expect((await td.fragments.getById(f1))!.dreamAttempts).toBe(1);
    await td.fragments.resetDreamTags([f1]);
    empty = false;
    const res2 = await loop.run(true);
    expect(res2.added).toBe(1);
    expect((await td.fragments.getById(f1))!.isDreamed).toBe(true);
  });

  it("markDreamed 失败：不推进 checkpoint、碎片仍未做梦，下一轮重试", async () => {
    const f1 = await addFrag("标记失败要重试");
    jest.spyOn(td.fragments, "markDreamed").mockRejectedValueOnce(new Error("mark boom"));
    const { loop } = makeLoop({ consolidate: async () => [mem("m-mark", "标记失败", [f1])] });

    const res = await loop.run(true);
    expect(res.processedFragments).toBe(1);
    expect(logger.markDreamed).toHaveBeenCalledWith(expect.any(Number), false, "mark boom");
    expect(new CheckpointStore(td.dir).exists()).toBe(false);
    expect((await td.fragments.getById(f1))!.isDreamed).toBe(false);

    const res2 = await loop.run(true);
    expect(res2.triggered).toBe(true);
    // markDreamed 也失败了 → markFailed 给了冷却，下一轮不会立刻取到
    expect((await td.fragments.getById(f1))!.isDreamed).toBe(false);
    await td.fragments.resetDreamTags([f1]);
    const res3 = await loop.run(true);
    expect(res3.triggered).toBe(true);
    expect((await td.fragments.getById(f1))!.isDreamed).toBe(true);
  });

  // ---- 信号 / 时效 ----

  it("信号统计加载失败：只告警，记忆照常写入", async () => {
    const f1 = await addFrag("信号表挂了也不能丢记忆");
    jest.spyOn(signalStore, "getSignalStatsBatch").mockRejectedValueOnce(new Error("signals down"));
    const { loop } = makeLoop({ consolidate: async () => [mem("m-sig", "信号失败仍写入", [f1])] });
    const res = await loop.run(true);
    expect(res.added).toBe(1);
    expect((await td.memories.getAll()).map(m => m.content)).toContain("信号失败仍写入");
  });

  it("新旧时效：被取代的旧记忆标失效而不是两条并存", async () => {
    const [oldId] = await td.memories.addBatch([
      { content: "代理走香港节点", embedding: unitEmbedding(300), score: 5 },
    ]);
    const f1 = await addFrag("代理改走东京节点");
    const { loop } = makeLoop({
      consolidate: async () => [mem("m-new-sup", "代理改走东京节点", [f1])],
      resolveSuperseded: async () => [{ id: oldId, reason: "新事实取代" }],
    });
    const res = await loop.run(true);
    expect(res.added).toBe(1);
    expect((await td.memories.getById(oldId))!.invalidAt).toBeGreaterThan(0);
  });

  it("新旧时效检查抛错：不影响本轮做梦", async () => {
    await td.memories.addBatch([{ content: "旧记忆", embedding: unitEmbedding(301), score: 5 }]);
    const f1 = await addFrag("新记忆");
    const { loop } = makeLoop({
      consolidate: async () => [mem("m-sup-fail", "新记忆内容", [f1])],
      resolveSuperseded: async () => {
        throw new Error("supersede boom");
      },
    });
    const res = await loop.run(true);
    expect(res.added).toBe(1);
  });

  // ---- L2 查重 ----

  it("L2 已有近似内容（子串）：跳过写入但碎片照样算处理完", async () => {
    await td.memories.add({
      content: "项目部署在腾讯云东京机房使用Tailscale组网",
      embedding: unitEmbedding(302),
      score: 5,
    });
    const f1 = await addFrag("部署补充");
    const { loop } = makeLoop({
      consolidate: async () => [mem("m-sub", "项目部署在腾讯云东京机房使用Tailscale", [f1])],
    });
    const res = await loop.run(true);
    expect(res.added).toBe(0);
    expect(logger.l2Skip).toHaveBeenCalledWith(1, expect.stringContaining("duplicate with L2"), 1);
    expect((await td.fragments.getById(f1))!.isDreamed).toBe(true);
  });

  it("同批内重复：第二条被跳过，只写一条", async () => {
    const f1 = await addFrag("批内重复");
    const { loop } = makeLoop({
      consolidate: async () => [
        mem("m-a", "部署脚本统一放在scripts目录下执行", [f1]),
        mem("m-b", "部署脚本统一放在scripts目录下执行并记录日志", [f1]),
      ],
    });
    const res = await loop.run(true);
    expect(res.added).toBe(1);
    expect(logger.l2Skip).toHaveBeenCalledWith(1, expect.stringContaining("duplicate in batch"), 1);
  });

  // ---- L2 容量治理 ----

  it("L2 容量治理：超上限降级到 L3，近重复只降多余说法并标注并入对象", async () => {
    process.env.DREAM_L2_MAX_COUNT = "100";
    process.env.DREAM_L2_DEMOTE_BATCH = "200";
    const entries: any[] = [];
    for (let i = 0; i < 103; i++) {
      entries.push({ content: `记忆条目${i}号：内容互不相同第${i}项`, embedding: unitEmbedding(i), score: 3 });
    }
    entries.push({ content: "越南出差记录：北宁工厂调试设备并记录日志", embedding: unitEmbedding(500), score: 1 });
    entries.push({ content: "越南出差记录：北宁工厂调试设备", embedding: unitEmbedding(500), score: 1 });
    await td.memories.addBatch(entries);
    const table: any = await td.db.getMemoryTable();
    await table.update({ where: "true", values: { createdAt: Date.now() - 40 * 86400_000 } });

    const { loop } = makeLoop();
    const res = await loop.run(true);

    expect(res.demoted).toBe(5);
    expect(res.pruned).toBe(0);
    expect(await td.memories.count()).toBe(100);
    const archived = await td.archive.getAll();
    expect(archived).toHaveLength(5);
    expect(archived.some(a => a.reason.includes("近重复"))).toBe(true);
  });

  it("容量治理：归档失败只告警，对应 L2 记忆保留", async () => {
    process.env.DREAM_L2_MAX_COUNT = "100";
    for (let i = 0; i < 101; i++) {
      await td.memories.add({ content: `治理失败条目${i}`, embedding: unitEmbedding(i), score: 3 });
    }
    // 够老才会进入 selectDemotions 候选；否则只会走「仍超限追加」分支
    const table: any = await td.db.getMemoryTable();
    await table.update({ where: "true", values: { createdAt: Date.now() - 40 * 86400_000 } });
    jest.spyOn(td.archive, "add").mockRejectedValueOnce(new Error("archive down"));
    const { loop } = makeLoop();
    const res = await loop.run(true);
    expect(res.demoted).toBe(0);
    expect(await td.memories.count()).toBe(101);
    jest.restoreAllMocks();
  });

  it("容量治理：L2 读取异常只告警，不影响收尾", async () => {
    jest.spyOn(td.memories, "getAll").mockRejectedValueOnce(new Error("l2 down"));
    const { loop } = makeLoop();
    const res = await loop.run(true);
    expect(res.triggered).toBe(true);
  });

  // ---- 失效记忆归档 ----

  it("失效记忆归档：宽限期后搬去 L3，永久记忆保留", async () => {
    const [oldId, permId] = await td.memories.addBatch([
      { content: "被取代的旧记忆", embedding: unitEmbedding(700), score: 4 },
      { content: "永久记忆", embedding: unitEmbedding(701), score: 4, isPermanent: true },
    ]);
    await td.memories.markInvalid(oldId, Date.now() - 8 * 86400_000);
    await td.memories.markInvalid(permId, Date.now() - 8 * 86400_000);
    const { loop } = makeLoop();
    await loop.run(true);

    expect(await td.memories.getById(oldId)).toBeNull();
    expect((await td.archive.getAll()).map(a => a.id)).toContain(oldId);
    expect(await td.memories.getById(permId)).not.toBeNull();
  });

  it("失效归档：宽限期内不动", async () => {
    const [id] = await td.memories.addBatch([
      { content: "刚失效的记忆", embedding: unitEmbedding(702), score: 4 },
    ]);
    await td.memories.markInvalid(id, Date.now() - 1 * 86400_000);
    const { loop } = makeLoop();
    await loop.run(true);
    expect(await td.memories.getById(id)).not.toBeNull();
  });

  it("失效归档：写 L3 失败则保留 L2", async () => {
    const [id] = await td.memories.addBatch([
      { content: "归档失败的记忆", embedding: unitEmbedding(703), score: 4 },
    ]);
    await td.memories.markInvalid(id, Date.now() - 8 * 86400_000);
    jest.spyOn(td.archive, "add").mockRejectedValueOnce(new Error("l3 down"));
    const { loop } = makeLoop();
    await loop.run(true);
    expect(await td.memories.getById(id)).not.toBeNull();
  });

  it("失效归档：listInvalid 异常只告警", async () => {
    jest.spyOn(td.memories, "listInvalid").mockRejectedValueOnce(new Error("invalid list down"));
    const { loop } = makeLoop();
    const res = await loop.run(true);
    expect(res.triggered).toBe(true);
  });

  // ---- 事件提取 / Profile ----

  it("事件提取：从 dreamed 碎片提取事件并 upsert 到 ProfileStore", async () => {
    await eventStore.init();
    await profileStore.init();
    const f1 = await addFrag("I've decided to use Tailscale for the VPN and I prefer dark mode interfaces");
    const { loop } = makeLoop({
      consolidate: async () => [mem("m-ev", "决策与偏好记录", [f1])],
      eventStore,
      profileStore,
    });
    const res = await loop.run(true);
    expect(res.processedFragments).toBe(1);
    expect(await eventStore.count()).toBeGreaterThan(0);
    expect((await profileStore.getAll()).length).toBeGreaterThan(0);
  });

  it("ProfileStore 更新失败：只告警", async () => {
    await eventStore.init();
    await profileStore.init();
    jest.spyOn(profileStore, "upsertBatch").mockRejectedValueOnce(new Error("profile boom"));
    const f1 = await addFrag("I've decided to use postgres");
    const { loop } = makeLoop({
      consolidate: async () => [mem("m-ev2", "数据库选型", [f1])],
      eventStore,
      profileStore,
    });
    const res = await loop.run(true);
    expect(res.triggered).toBe(true);
  });

  it("事件提取异常：只告警不影响收尾", async () => {
    await eventStore.init();
    jest.spyOn(td.fragments, "getAll").mockRejectedValueOnce(new Error("frag list boom"));
    const f1 = await addFrag("I've decided to use redis");
    const { loop } = makeLoop({
      consolidate: async () => [mem("m-ev3", "缓存选型", [f1])],
      eventStore,
    });
    const res = await loop.run(true);
    expect(res.triggered).toBe(true);
  });

  // ---- TTL / 物理删除 ----

  it("TTL：已晋升/L3 来源/有召回信号的碎片豁免，其余标过期", async () => {
    const old = Date.now() - 1000;
    const fPlain = await addFrag("普通过期候选", { timestamp: old });
    const fPromoted = await addFrag("已晋升为记忆", { timestamp: old });
    const fArchived = await addFrag("已归档记忆来源", { timestamp: old });
    const fRecalled = await addFrag("被召回过", { timestamp: old });
    await td.fragments.markDreamed([fPlain, fPromoted, fArchived, fRecalled]);
    await td.memories.addBatch([
      { content: "晋升后的记忆", embedding: unitEmbedding(710), score: 5, sourceFragments: [fPromoted] },
    ]);
    await td.archive.add({
      id: "arch-ttl-1",
      content: "归档记忆",
      embedding: unitEmbedding(711),
      score: 3,
      originalScore: 3,
      reason: "test",
      sourceFragments: [fArchived],
    });
    jest.spyOn(signalStore, "getSignalStatsBatch").mockResolvedValueOnce(
      new Map([
        [fRecalled, { recallCount: 2, uniqueQueries: 1, avgRelevance: 0.9, lastRecalledAt: Date.now() }],
      ]) as any
    );

    const { loop } = makeLoop({ config: { ttlDays: 0 } });
    await loop.run(true);

    // 标记过期后同一轮就会物理删除，所以这里查的是「还在不在」
    expect(await td.fragments.getById(fPlain)).toBeNull();
    expect((await td.fragments.getById(fPromoted))!.isExpired).toBe(false);
    expect((await td.fragments.getById(fArchived))!.isExpired).toBe(false);
    expect((await td.fragments.getById(fRecalled))!.isExpired).toBe(false);
  });

  it("TTL：读取 L3 失败仍继续（豁免只覆盖 L2）", async () => {
    const old = Date.now() - 1000;
    const f1 = await addFrag("L3 读不到也要清理", { timestamp: old });
    await td.fragments.markDreamed([f1]);
    jest.spyOn(td.archive, "getAll").mockRejectedValueOnce(new Error("l3 read down"));
    const { loop } = makeLoop({ config: { ttlDays: 0 } });
    await loop.run(true);
    expect(await td.fragments.getById(f1)).toBeNull();
  });

  it("物理删除过期碎片：删除成功记录数量", async () => {
    const fOld = await addFrag("很久以前的过期碎片", { timestamp: Date.now() - 100 * 86400_000 });
    await td.fragments.markDreamed([fOld]);
    await td.fragments.markExpired([fOld]);
    const { loop } = makeLoop();
    await loop.run(true);
    expect(await td.fragments.getById(fOld)).toBeNull();
  });

  it("物理删除过期碎片失败：只告警", async () => {
    jest.spyOn(td.fragments, "deleteExpiredFragments").mockRejectedValueOnce(new Error("delete down"));
    const { loop } = makeLoop();
    const res = await loop.run(true);
    expect(res.triggered).toBe(true);
  });

  // ---- 收尾 ----

  it("getEventLogger 返回注入的日志器；MEMORY.md 行数计入结果", async () => {
    fs.writeFileSync(path.join(td.dir, "MEMORY.md"), "a\nb\nc\n");
    const { loop } = makeLoop();
    expect(loop.getEventLogger()).toBe(logger);
    const res = await loop.run(true);
    expect(res.memoryLines).toBe(4);
    loop.close();
    expect(logger.close).toHaveBeenCalled();
  });
});

describe("DreamLoop 内部保护分支 - 假 store", () => {
  let dir: string;
  let logger: ReturnType<typeof makeStubLogger>;
  let envBackup: Record<string, string | undefined>;

  const ENV = ["DREAM_MAX_DURATION_MIN", "DREAM_MAX_CONSECUTIVE_FAILURES"];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dreamloop-fake-"));
    logger = makeStubLogger();
    envBackup = {};
    for (const k of ENV) {
      envBackup[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of ENV) {
      if (envBackup[k] === undefined) delete process.env[k];
      else process.env[k] = envBackup[k];
    }
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeFakeLoop(opts: {
    batchSize?: number;
    batchIntervalMs?: number;
    getUndreamed?: () => Promise<any[]>;
    consolidate?: () => Promise<Memory[]>;
  } = {}) {
    const fragments = {
      getUndreamed: jest.fn(opts.getUndreamed ?? (async () => [])),
      markDreamed: jest.fn(async () => {}),
      getAll: jest.fn(async () => []),
      getExpiredCandidates: jest.fn(async () => []),
      deleteExpiredFragments: jest.fn(async () => 0),
    };
    const memories = {
      getAll: jest.fn(async () => []),
      add: jest.fn(async () => "added"),
      delete: jest.fn(async () => {}),
      markInvalid: jest.fn(async () => {}),
      listInvalid: jest.fn(async () => []),
    };
    const archive = { add: jest.fn(async () => "a"), getAll: jest.fn(async () => []) };
    const dreaming = {
      consolidate: jest.fn(opts.consolidate ?? (async () => [])),
      resolveSuperseded: jest.fn(async () => []),
    };
    const signals = { getSignalStatsBatch: jest.fn(async () => new Map()) };

    const loop = new DreamLoop(
      fragments as any,
      memories as any,
      archive as any,
      dreaming as any,
      new SynapsePruner(),
      signals as any,
      {
        scheduledMode: "off",
        batchSize: opts.batchSize ?? 50,
        batchIntervalMs: opts.batchIntervalMs ?? 0,
        maxMemoryTextLines: 200,
        memoryMdPath: path.join(dir, "MEMORY.md"),
        dataDir: dir,
        ttlDays: 180,
      },
      logger as any
    );
    return { loop, fragments, memories, archive, dreaming, signals };
  }

  it("总时长保护：超时提前结束（checkpoint 保留）", async () => {
    process.env.DREAM_MAX_DURATION_MIN = "1";
    const { loop } = makeFakeLoop();
    let t = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => (t += 61_000));
    const res = await loop.run(true);
    expect(res.triggered).toBe(true);
    expect(res.processedFragments).toBe(0);
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("getUndreamed 超过 BATCH_SIZE：JS 层截断", async () => {
    const frags = [1, 2, 3].map(i => ({ id: `f${i}`, content: `内容${i}`, timestamp: i }));
    const { loop, dreaming } = makeFakeLoop({ batchSize: 2, getUndreamed: async () => frags });
    await loop.run(true);
    expect(dreaming.consolidate).toHaveBeenCalledTimes(1);
    expect((dreaming.consolidate.mock.calls as any[])[0][0]).toHaveLength(2);
  });

  it("prompt 过长：只处理能放下的前缀，不截断内容", async () => {
    const frags = [
      { id: "f1", content: "a".repeat(30000), timestamp: 1 },
      { id: "f2", content: "b".repeat(30000), timestamp: 2 },
    ];
    const { loop, dreaming } = makeFakeLoop({ getUndreamed: async () => frags });
    await loop.run(true);
    const passed: any[] = (dreaming.consolidate.mock.calls as any[])[0][0];
    // 50K 预算只放得下第一条，第二条留到下一批；内容原样，绝不截断后还标已做梦
    expect(passed).toHaveLength(1);
    expect(passed[0].content).toHaveLength(30000);
    expect(passed[0].content.endsWith("…")).toBe(false);
  });

  it("查询连续失败达上限：放弃本轮，不挂死", async () => {
    process.env.DREAM_MAX_CONSECUTIVE_FAILURES = "2";
    const { loop, fragments } = makeFakeLoop({
      getUndreamed: async () => {
        throw new Error("db hang");
      },
    });
    const res = await loop.run(true);
    expect(fragments.getUndreamed).toHaveBeenCalledTimes(2);
    expect(res.triggered).toBe(true);
    expect(res.processedFragments).toBe(0);
  });

  it("查询失败一次后成功：失败计数重置并继续处理", async () => {
    process.env.DREAM_MAX_CONSECUTIVE_FAILURES = "2";
    let first = true;
    const { loop, fragments, dreaming } = makeFakeLoop({
      getUndreamed: async () => {
        if (first) {
          first = false;
          throw new Error("transient");
        }
        return [{ id: "f1", content: "内容", timestamp: 1 }];
      },
      consolidate: async () => [mem("m-fake", "假记忆", ["f1"])],
    });
    const res = await loop.run(true);
    expect(fragments.getUndreamed).toHaveBeenCalledTimes(3);
    expect(dreaming.consolidate).toHaveBeenCalledTimes(1);
    expect(res.processedFragments).toBe(1);
  });
});
