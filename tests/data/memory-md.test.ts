/**
 * MemoryMDStore（Layer 1 热记忆缓存）集成测试
 *
 * 用临时 Markdown 文件路径，绝不碰仓库里的 DREAM_MEMORY.md。
 * 覆盖：load/parse、save 往返、get 防抖、syncFromLayer2 的筛选/截断/继承、统计与清空。
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { MemoryMDStore, createMemoryMDStore } from "../../src/data/memory-md";
import type { MemoryStore } from "../../src/data/memory-store";
import { makeMemory } from "../helpers";

const FIXTURE = `# 🧠 热记忆存储 (Layer 1)

## 🧠 记忆：mem-a

**评分**: 8.5
**标签**: alpha, beta
**访问次数**: 3

第一条内容
第二行

## 🧠 记忆：mem-b

**评分**: 2
**标签**: gamma
**访问次数**: 1

第二条内容
`;

/** 只实现 syncFromLayer2 用到的 getAll，其余方法不需要 */
function stubLayer2(memories: ReturnType<typeof makeMemory>[] | (() => Promise<never>)): MemoryStore {
  const getAll = typeof memories === "function" ? memories : async () => memories;
  return { getAll } as unknown as MemoryStore;
}

describe("MemoryMDStore - 文件层集成", () => {
  let dir: string;
  let filePath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-md-"));
    filePath = path.join(dir, "DREAM_MEMORY.md");
  });

  afterEach(() => {
    jest.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const writeFixture = () => fs.writeFileSync(filePath, FIXTURE, "utf-8");
  const newStore = (config: { autoSave?: boolean; maxMemories?: number } = {}) =>
    new MemoryMDStore({ filePath, ...config });

  it("load() 文件不存在时静默返回，缓存为空", () => {
    const store = newStore();
    expect(() => store.load()).not.toThrow();
    expect(store.getAll()).toEqual([]);
  });

  it("load() 解析 Markdown：id、小数评分、标签、访问次数与内容", () => {
    writeFixture();
    const store = newStore({ autoSave: false });
    store.load();

    const all = store.getAll();
    expect(all.map(m => m.id).sort()).toEqual(["mem-a", "mem-b"]);

    const a = all.find(m => m.id === "mem-a")!;
    expect(a.score).toBe(8.5); // 小数评分不能被抹平成整数
    expect(a.tags).toEqual(["alpha", "beta"]);
    expect(a.accessCount).toBe(3);
    expect(a.content).toBe("第一条内容\n第二行");

    const b = all.find(m => m.id === "mem-b")!;
    expect(b.score).toBe(2);
    expect(b.tags).toEqual(["gamma"]);
    expect(b.accessCount).toBe(1);
    expect(b.content).toBe("第二条内容");
  });

  it("get(id) 命中时累加 accessCount，未命中返回 null", () => {
    writeFixture();
    const store = newStore({ autoSave: false });
    store.load();

    const first = store.get("mem-a")!;
    expect(first.accessCount).toBe(4);
    expect(store.get("mem-a")!.accessCount).toBe(5);
    expect(store.get("nope")).toBeNull();
  });

  it("get() 触发 5 秒防抖写盘：多次访问只保存一次", () => {
    jest.useFakeTimers();
    writeFixture();
    const store = newStore(); // autoSave 默认 true
    store.load();
    const saveSpy = jest.spyOn(store, "save");

    store.get("mem-a");
    store.get("mem-b");
    jest.advanceTimersByTime(4999);
    expect(saveSpy).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(filePath)).toBe(true);
  });

  it("flush() 立即落盘待写修改，并取消防抖定时器", () => {
    jest.useFakeTimers();
    writeFixture();
    const store = newStore();
    store.load();
    const saveSpy = jest.spyOn(store, "save");
    store.get("mem-a"); // dirty + 装了定时器

    store.flush();
    expect(saveSpy).toHaveBeenCalledTimes(1);

    // 定时器已被取消：再走 5 秒不会重复保存
    jest.advanceTimersByTime(5000);
    expect(saveSpy).toHaveBeenCalledTimes(1);
  });

  it("save() 写盘后可由新实例 load() 读回 id / 评分 / 标签 / 访问次数", () => {
    writeFixture();
    const store = newStore({ autoSave: false });
    store.load();
    store.save();

    const reloaded = newStore({ autoSave: false });
    reloaded.load();
    const all = reloaded.getAll();
    expect(all).toHaveLength(2);

    const a = all.find(m => m.id === "mem-a")!;
    expect(a.score).toBe(8.5);
    expect(a.tags).toEqual(["alpha", "beta"]);
    expect(a.accessCount).toBe(3);
    // 解析器把分隔线 "---" 也当成内容行，这是当前实现的既有行为
    expect(a.content.startsWith("第一条内容\n第二行")).toBe(true);
  });

  it("toMarkdown() 按评分降序输出，并带数量/容量表头；空缓存写「暂无记忆」", () => {
    writeFixture();
    const store = newStore({ autoSave: false, maxMemories: 7 });
    store.load();

    const md = store.toMarkdown();
    expect(md).toContain("**记忆数量**: 2");
    expect(md).toContain("**最大容量**: 7");
    expect(md.indexOf("记忆：mem-a")).toBeLessThan(md.indexOf("记忆：mem-b"));

    const empty = newStore({ autoSave: false });
    expect(empty.toMarkdown()).toContain("*暂无记忆*");
  });

  it("syncFromLayer2 未设置 Layer 2 时只告警，不抛错也不改动缓存", async () => {
    writeFixture();
    const store = newStore({ autoSave: false });
    store.load();

    await expect(store.syncFromLayer2()).resolves.toBeUndefined();
    expect(store.getAll().map(m => m.id).sort()).toEqual(["mem-a", "mem-b"]);
  });

  it("syncFromLayer2 排除失效记忆，并按 maxMemories 截断、按评分取前 N", async () => {
    const store = newStore({ maxMemories: 2 });
    const memories = [
      makeMemory("m1", "高分", { score: 9 }),
      makeMemory("m2", "低分", { score: 3 }),
      makeMemory("m3", "已失效", { score: 10, invalidAt: 123 }),
    ];
    store.setMemoryStore(stubLayer2(memories));

    await store.syncFromLayer2();

    const ids = store.getAll().map(m => m.id).sort();
    expect(ids).toEqual(["m1", "m2"]); // m3 失效被排除，m2 被容量截断保留（评分高于其它候选）
    expect(fs.existsSync(filePath)).toBe(true); // autoSave 默认 true
  });

  it("syncFromLayer2 继承旧缓存的 accessCount（跨同步不重置）", async () => {
    writeFixture();
    const store = newStore({ autoSave: false });
    store.load();
    expect(store.get("mem-a")!.accessCount).toBe(4); // load 的 3 + 本次访问

    store.setMemoryStore(stubLayer2([makeMemory("mem-a", "新的内容", { score: 6 })]));
    await store.syncFromLayer2();

    const a = store.getAll().find(m => m.id === "mem-a")!;
    expect(a.accessCount).toBe(4); // getAll 不累加，读到的是同步后继承的值
    expect(a.content).toBe("新的内容"); // 内容以 L2 为准
    expect(store.getAll()).toHaveLength(1); // mem-b 已不在 L2，被同步清掉
  });

  it("autoSave=false 时 syncFromLayer2 不写盘", async () => {
    const store = newStore({ autoSave: false });
    store.setMemoryStore(stubLayer2([makeMemory("m1", "内容")]));

    await store.syncFromLayer2();

    expect(store.getAll()).toHaveLength(1);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it("syncFromLayer2 在 Layer 2 读取失败时向上抛出", async () => {
    const store = newStore({ autoSave: false });
    store.setMemoryStore(stubLayer2(async () => { throw new Error("layer2 boom"); }));

    await expect(store.syncFromLayer2()).rejects.toThrow("layer2 boom");
  });

  it("clear() 清空缓存并立即写盘", () => {
    writeFixture();
    const store = newStore(); // autoSave true → clear 直接 save
    store.load();
    store.clear();

    expect(store.getAll()).toEqual([]);
    expect(fs.readFileSync(filePath, "utf-8")).toContain("*暂无记忆*");
  });

  it("getStats() 汇总条数、访问次数、平均分与标签计数；空集合平均分为 0", () => {
    writeFixture();
    const store = newStore({ autoSave: false });
    store.load();

    const stats = store.getStats();
    expect(stats.totalMemories).toBe(2);
    expect(stats.totalAccessCount).toBe(4);
    expect(stats.avgScore).toBeCloseTo((8.5 + 2) / 2);
    expect(stats.tags).toEqual({ alpha: 1, beta: 1, gamma: 1 });

    expect(newStore().getStats()).toEqual({
      totalMemories: 0,
      totalAccessCount: 0,
      avgScore: 0,
      tags: {},
    });
  });

  it("getMarkdownContent() 返回文件原文；文件不存在返回空串", async () => {
    writeFixture();
    const store = newStore({ autoSave: false });
    expect(await store.getMarkdownContent()).toBe(FIXTURE);

    const missing = new MemoryMDStore({ filePath: path.join(dir, "nope.md"), autoSave: false });
    expect(await missing.getMarkdownContent()).toBe("");
  });

  it("syncFromLayer2：旧记忆走 L1 历史高频，再用全量 Top 补满", async () => {
    // 预置 L1：m-old 是 48h 前的老记忆，但有 5 次访问历史
    fs.writeFileSync(
      filePath,
      `## 🧠 记忆：m-old\n\n**评分**: 1\n**访问次数**: 5\n\n旧内容\n`,
      "utf-8"
    );
    const store = newStore({ autoSave: false });
    store.load();

    const twoDaysAgo = Date.now() - 48 * 60 * 60 * 1000;
    store.setMemoryStore(stubLayer2([
      makeMemory("m-old", "旧内容（L2 新版）", { score: 1, createdAt: twoDaysAgo, updatedAt: twoDaysAgo }),
      makeMemory("m-new", "新内容", { score: 2, createdAt: twoDaysAgo, updatedAt: twoDaysAgo }),
    ]));

    await store.syncFromLayer2();

    const all = store.getAll();
    expect(all.map(m => m.id).sort()).toEqual(["m-new", "m-old"]);
    expect(all.find(m => m.id === "m-old")!.accessCount).toBe(5); // 历史高频被继承
    expect(all.find(m => m.id === "m-old")!.content).toBe("旧内容（L2 新版）");
  });

  it("syncFromLayer2 不再把被挤出的记忆写进 Layer 3", async () => {
    const archive = { add: jest.fn() } as any;
    const store = newStore({ autoSave: false });
    store.setArchiveStore(archive);
    store.setMemoryStore(stubLayer2([makeMemory("m1", "x")]));

    await store.syncFromLayer2();

    expect(archive.add).not.toHaveBeenCalled();
  });

  it("toMarkdown() 同评分时按 accessCount 降序", () => {
    fs.writeFileSync(
      filePath,
      `## 🧠 记忆：low\n\n**评分**: 5\n**访问次数**: 1\n\n低访问\n\n## 🧠 记忆：high\n\n**评分**: 5\n**访问次数**: 9\n\n高访问\n`,
      "utf-8"
    );
    const store = newStore({ autoSave: false });
    store.load();

    const md = store.toMarkdown();
    expect(md.indexOf("记忆：high")).toBeLessThan(md.indexOf("记忆：low"));
  });

  it("createMemoryMDStore 工厂返回可用实例", () => {
    const store = createMemoryMDStore({ filePath, autoSave: false });
    expect(store).toBeInstanceOf(MemoryMDStore);
    expect(store.getAll()).toEqual([]);
  });
});
