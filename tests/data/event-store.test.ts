/**
 * EventStore（事件存储）集成测试
 *
 * 临时 LanceDB 库，不碰真实库。Event 需要 createdAt 与 sourceFragmentIds 字段。
 * 覆盖：建表、写入/读回、去重、批量、按类型查询、搜索（FTS 失败时降级 LIKE）、
 * 过期清理与渲染。
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EventStore, type Event } from "../../src/data/event-store";
import { LanceDBClient } from "../../src/data/lancedb";
import { makeTestDb, type TestDb } from "../helpers";

jest.setTimeout(60000);

type NewEvent = Omit<Event, "id">;

const evt = (over: Partial<NewEvent> = {}): NewEvent => ({
  eventType: "fact",
  content: "默认内容",
  confidence: 0.8,
  sourceFragmentIds: [],
  createdAt: Date.now(),
  ...over,
});

describe("EventStore - Integration", () => {
  let t: TestDb;
  let store: EventStore;

  beforeAll(async () => {
    t = await makeTestDb();
    store = new EventStore(t.db);
    await store.init();
  });

  afterAll(async () => {
    await t.cleanup();
  });

  beforeEach(async () => {
    const table = await t.db.openTable("events");
    await table.delete("true");
  });

  it("count() 空表返回 0", async () => {
    expect(await store.count()).toBe(0);
  });

  it("init() 对已存在的表幂等", async () => {
    await expect(store.init()).resolves.toBeUndefined();
    await expect(store.init()).resolves.toBeUndefined();
  });

  it("add() 写入后 getById 读回全部字段", async () => {
    const createdAt = Date.now() - 1234;
    const id = await store.add(
      evt({
        eventType: "decision",
        content: "决定使用 TypeScript 作为主语言",
        subject: "language",
        timestampRef: "2026-12",
        confidence: 0.9,
        sourceFragmentIds: ["f1", "f2"],
        createdAt,
      })
    );

    expect(id).toEqual(expect.any(String));
    const e = await store.getById(id);
    expect(e).toEqual({
      id,
      eventType: "decision",
      content: "决定使用 TypeScript 作为主语言",
      subject: "language",
      timestampRef: "2026-12",
      confidence: expect.any(Number),
      sourceFragmentIds: ["f1", "f2"],
      createdAt,
    });
    expect(e!.confidence).toBeCloseTo(0.9); // Float32 列
  });

  it("add() 缺省 subject/timestampRef 时读回 undefined", async () => {
    const id = await store.add(evt({ content: "没有可选项的事件" }));
    const e = await store.getById(id);
    expect(e!.subject).toBeUndefined();
    expect(e!.timestampRef).toBeUndefined();
    expect(e!.sourceFragmentIds).toEqual([]);
  });

  it("add() 同类型同内容去重，返回已有 id；不同类型则新建", async () => {
    const first = await store.add(evt({ eventType: "commitment", content: "周五前交报告" }));
    const second = await store.add(evt({ eventType: "commitment", content: "周五前交报告" }));
    expect(second).toBe(first);
    expect(await store.count()).toBe(1);

    const otherType = await store.add(evt({ eventType: "decision", content: "周五前交报告" }));
    expect(otherType).not.toBe(first);
    expect(await store.count()).toBe(2);
  });

  it("add() 对含单引号的内容也能去重（LIKE 前缀已转义）", async () => {
    const first = await store.add(evt({ content: "O'Brien 负责后端" }));
    const second = await store.add(evt({ content: "O'Brien 负责后端" }));
    expect(second).toBe(first);
    expect(await store.count()).toBe(1);
  });

  it("addBatch() 按顺序返回 id，批内重复内容复用同一个 id", async () => {
    const ids = await store.addBatch([
      evt({ eventType: "preference", content: "喜欢深色主题" }),
      evt({ eventType: "preference", content: "喜欢深色主题" }),
      evt({ eventType: "question", content: "怎么做增量索引？" }),
    ]);

    expect(ids).toHaveLength(3);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(await store.count()).toBe(2);
  });

  it("getById() 不存在时返回 null", async () => {
    expect(await store.getById("no-such-id")).toBeNull();
  });

  it("getByType() 只返回该类型，按 createdAt 降序", async () => {
    const now = Date.now();
    await store.add(evt({ eventType: "fact", content: "较早的事实", createdAt: now - 5000 }));
    await store.add(evt({ eventType: "fact", content: "较新的事实", createdAt: now }));
    await store.add(evt({ eventType: "foresight", content: "未来可能要做的事", createdAt: now }));

    const facts = await store.getByType("fact");
    expect(facts.map(e => e.content)).toEqual(["较新的事实", "较早的事实"]);
    expect(await store.getByType("question")).toEqual([]);
  });

  it("search() 命中关键字、无命中返回空、limit 生效", async () => {
    await store.add(evt({ content: "决定使用 TypeScript 作为主语言" }));
    await store.add(evt({ content: "TypeScript 的类型系统很好用" }));

    const hits = await store.search("TypeScript");
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits.map(e => e.content).join()).toContain("TypeScript");

    expect(await store.search("完全不存在的关键词xyz")).toEqual([]);
    expect(await store.search("TypeScript", 1)).toHaveLength(1);
  });

  it("search() 查询含单引号时转义后不抛错", async () => {
    await store.add(evt({ content: "O'Brien 负责后端" }));
    const hits = await store.search("O'Brien");
    expect(hits.map(e => e.content)).toContain("O'Brien 负责后端");
  });

  it("cleanupOldEvents() 只删「超期且低置信度」的事件", async () => {
    const day = 24 * 60 * 60 * 1000;
    const oldLow = await store.add(evt({ content: "一年前的低置信度", createdAt: Date.now() - 400 * day, confidence: 0.2 }));
    const oldHigh = await store.add(evt({ content: "一年的高置信度", createdAt: Date.now() - 400 * day, confidence: 0.9 }));
    const recentLow = await store.add(evt({ content: "刚发生的低置信度", createdAt: Date.now(), confidence: 0.2 }));

    expect(await store.cleanupOldEvents(365, 0.5)).toBe(1);
    expect(await store.getById(oldLow)).toBeNull();
    expect(await store.getById(oldHigh)).not.toBeNull();
    expect(await store.getById(recentLow)).not.toBeNull();

    // 没有可清理的行时返回 0
    expect(await store.cleanupOldEvents(365, 0.5)).toBe(0);
  });

  it("renderEvents() 空数组返回空串，按类型分组并带置信度百分比", async () => {
    expect(store.renderEvents([])).toBe("");

    const md = store.renderEvents([
      {
        id: "1", eventType: "decision", content: "选 A 方案", confidence: 0.9,
        sourceFragmentIds: [], createdAt: Date.now(),
      },
      {
        id: "2", eventType: "fact", content: "项目用 TS", confidence: 0.75,
        sourceFragmentIds: [], createdAt: Date.now(),
      },
    ]);

    expect(md).toContain("--- Extracted Events ---");
    expect(md).toContain("### ✅ Decisions");
    expect(md).toContain("### 📌 Facts");
    expect(md).toContain("选 A 方案 (confidence: 90%)");
    expect(md).toContain("项目用 TS (confidence: 75%)");
  });

  it("renderEvents() 同类型最多渲染 10 条", () => {
    const events: Event[] = Array.from({ length: 12 }, (_, i) => ({
      id: `id-${i}`,
      eventType: "fact",
      content: `事实 ${i}`,
      confidence: 0.5,
      sourceFragmentIds: [],
      createdAt: Date.now(),
    }));

    const md = store.renderEvents(events);
    expect(md.split("\n").filter(l => l.startsWith("- "))).toHaveLength(10);
    expect(md).toContain("事实 9");
    expect(md).not.toContain("事实 10");
  });

  it("init() 在全新的库里建 events 表并可读写", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "event-init-"));
    const db = new LanceDBClient({ dbPath: dir });
    try {
      await db.connect(); // 只连接、不 init
      const fresh = new EventStore(db);
      await fresh.init();
      await fresh.init(); // 第二次走「已存在」分支

      const id = await fresh.add(evt({ content: "新库里的第一条事件" }));
      expect((await fresh.getById(id))!.content).toBe("新库里的第一条事件");
    } finally {
      await db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
