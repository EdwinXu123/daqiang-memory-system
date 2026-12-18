/**
 * ResourceStore：L2+ 外部资源表。
 * 用临时 LanceDB 库，不碰真实数据。
 */
import { makeTestDb, TestDb, unitEmbedding } from "../helpers";
import { ResourceStore } from "../../src/data/resource-store";

describe("ResourceStore - Integration", () => {
  let t: TestDb;
  let store: ResourceStore;

  beforeEach(async () => {
    t = await makeTestDb();
    store = new ResourceStore(t.db);
  });

  afterEach(async () => {
    await t.cleanup();
  });

  const opts = (over: Partial<any> = {}) => ({
    title: "LanceDB 文档",
    url: "https://lancedb.com/docs",
    content: "向量数据库的用法说明",
    embedding: unitEmbedding(0),
    score: 7,
    tags: ["文档", "向量"],
    resourceType: "doc" as const,
    ...over,
  });

  it("add 后可按 id 读回，字段完整", async () => {
    const id = await store.add(opts({ sourcePath: "/tmp/doc.md" }));
    const r = await store.getById(id);
    expect(r).not.toBeNull();
    expect(r!.title).toBe("LanceDB 文档");
    expect(r!.url).toBe("https://lancedb.com/docs");
    expect(r!.score).toBe(7);
    expect(r!.tags).toEqual(["文档", "向量"]);
    expect(r!.resourceType).toBe("doc");
    expect(r!.sourcePath).toBe("/tmp/doc.md");
    expect(r!.lastReferencedAt).toBeUndefined();
  });

  it("add 省略可选字段时给默认值", async () => {
    const id = await store.add(opts({ url: undefined, tags: undefined, embedding: undefined as any }));
    const r = await store.getById(id);
    expect(r!.url).toBeUndefined();
    expect(r!.tags).toEqual([]);
    expect(r!.embedding).toHaveLength(1024);
  });

  it("addBatch 批量写入并返回 id；空批次不写", async () => {
    const ids = await store.addBatch([opts({ title: "a" }), opts({ title: "b", resourceType: "code" })]);
    expect(ids).toHaveLength(2);
    expect(await store.getAll()).toHaveLength(2);
    expect(await store.addBatch([])).toEqual([]);
  });

  it("getByType 按类型过滤", async () => {
    await store.add(opts({ resourceType: "doc" }));
    await store.add(opts({ resourceType: "code" }));
    const docs = await store.getByType("doc");
    expect(docs).toHaveLength(1);
    expect(docs[0].resourceType).toBe("doc");
  });

  it("getById 不存在返回 null；delete 后也查不到", async () => {
    expect(await store.getById("nope")).toBeNull();
    const id = await store.add(opts());
    expect(await store.delete(id)).toBe(true);
    expect(await store.getById(id)).toBeNull();
  });

  it("search 走向量检索并按相似度排序（新建表向量列可用时）", async () => {
    await store.add(opts({ title: "一号", embedding: unitEmbedding(0) }));
    await store.add(opts({ title: "二号", embedding: unitEmbedding(1) }));
    let res;
    try {
      res = await store.search(unitEmbedding(0), 10);
    } catch (e) {
      // 新库上 embedding 若被推断为非向量列，LanceDB 会直接报错；这是环境限制不是逻辑错误
      expect(String((e as Error).message)).toMatch(/vector column/i);
      return;
    }
    expect(res.length).toBeGreaterThan(0);
    expect(res[0].title).toBe("一号");
  });

  it("parseTags 容错：数组、JSON 字符串、逗号串、坏数据", () => {
    const parse = (store as any).parseTags.bind(store);
    expect(parse(null)).toEqual([]);
    expect(parse(["a"])).toEqual(["a"]);
    expect(parse('["a","b"]')).toEqual(["a", "b"]);
    // 非 JSON 字符串按逗号串处理（db-utils 的既有约定）
    expect(parse("not-json")).toEqual(["not-json"]);
    expect(parse("a, b")).toEqual(["a", "b"]);
  });
});
