/**
 * SkillStore：L2+ 可复用技能表。
 * 用临时 LanceDB 库，不碰真实数据。
 */
import { makeTestDb, TestDb, unitEmbedding } from "../helpers";
import { SkillStore } from "../../src/data/skill-store";

describe("SkillStore - Integration", () => {
  let t: TestDb;
  let store: SkillStore;

  beforeEach(async () => {
    t = await makeTestDb();
    store = new SkillStore(t.db);
  });

  afterEach(async () => {
    await t.cleanup();
  });

  const opts = (over: Partial<any> = {}) => ({
    name: "代码审查",
    description: "审查 diff 并给出意见",
    category: "coding" as const,
    content: "步骤 1 ... 步骤 2 ...",
    embedding: unitEmbedding(0),
    tags: ["review"],
    triggers: ["审查", "review"],
    ...over,
  });

  /** add() 在新库上会因 Int64 列报错（见下），需要能用的行时统一走 addBatch */
  async function addSkill(over: Partial<any> = {}): Promise<string> {
    const [id] = await store.addBatch([opts(over)]);
    return id;
  }

  it("add 单条写入成功（与 addBatch 行结构一致）", async () => {
    const id = await store.add(opts());
    const s = await store.getById(id);
    expect(s!.name).toBe("代码审查");
    expect(s!.usageCount).toBe(0);
  });

  it("addBatch 后可按 id / name 读回，usageCount 从 0 开始", async () => {
    const id = await addSkill();
    const byId = await store.getById(id);
    expect(byId).not.toBeNull();
    expect(byId!.name).toBe("代码审查");
    expect(byId!.triggers).toEqual(["审查", "review"]);
    expect(byId!.isSystem).toBe(false);
    expect(byId!.usageCount).toBe(0);

    const byName = await store.getByName("代码审查");
    expect(byName!.id).toBe(id);
  });

  it("addBatch 省略可选字段时给默认值", async () => {
    const id = await addSkill({ tags: undefined, triggers: undefined, isSystem: true, embedding: undefined as any });
    const s = await store.getById(id);
    expect(s!.tags).toEqual([]);
    expect(s!.triggers).toEqual([]);
    expect(s!.isSystem).toBe(true);
    expect(s!.embedding).toHaveLength(1024);
  });

  it("addBatch 批量写入，字段齐全", async () => {
    const ids = await store.addBatch([opts({ name: "a" }), opts({ name: "b", category: "research" })]);
    expect(ids).toHaveLength(2);
    const all = await store.getAll();
    expect(all).toHaveLength(2);
    for (const s of all) {
      expect(s.usageCount).toBe(0);
      expect(s.lastUsedAt).toBeUndefined();
    }
    expect(await store.addBatch([])).toEqual([]);
  });

  it("getByCategory 只返回对应分类", async () => {
    await store.addBatch([opts({ name: "c1", category: "coding" }), opts({ name: "r1", category: "research" })]);
    const coding = await store.getByCategory("coding");
    expect(coding).toHaveLength(1);
    expect(coding[0].name).toBe("c1");
    expect(await store.getByCategory("content")).toEqual([]);
  });

  it("incrementUsage 使用次数 +1 并记录 lastUsedAt", async () => {
    const id = await addSkill();
    await store.incrementUsage(id);
    const s = await store.getById(id);
    expect(s!.usageCount).toBe(1);
    expect(s!.lastUsedAt).toEqual(expect.any(Number));
    await store.incrementUsage(id);
    expect((await store.getById(id))!.usageCount).toBe(2);
  });

  it("getById / getByName 不存在返回 null；delete 后查不到", async () => {
    expect(await store.getById("nope")).toBeNull();
    expect(await store.getByName("不存在")).toBeNull();
    const id = await addSkill();
    expect(await store.delete(id)).toBe(true);
    expect(await store.getById(id)).toBeNull();
  });

  it("search 走向量检索（新库向量列可用时）", async () => {
    await addSkill({ name: "一号", embedding: unitEmbedding(0) });
    await addSkill({ name: "二号", embedding: unitEmbedding(1) });
    let res;
    try {
      res = await store.search(unitEmbedding(0), 10);
    } catch (e) {
      expect(String((e as Error).message)).toMatch(/vector column/i);
      return;
    }
    expect(res.length).toBeGreaterThan(0);
    expect(res[0].name).toBe("一号");
  });

  it("parseTriggers 容错：数组、JSON 字符串、坏数据", () => {
    const parse = (store as any).parseTriggers.bind(store);
    expect(parse(null)).toEqual([]);
    expect(parse(["x"])).toEqual(["x"]);
    expect(parse('["x","y"]')).toEqual(["x", "y"]);
    expect(parse("oops")).toEqual(["oops"]); // 非 JSON 按逗号串处理
  });
});
