/**
 * ProfileStore（用户画像）集成测试
 *
 * 临时 LanceDB 库，不碰真实库。注意：新 facet 默认 state=provisional，
 * getActive/getByType 只看 state=active，所以涉及它们的用例要显式把 state 改成 active。
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ProfileStore, type ProfileFacet, type FacetType } from "../../src/data/profile";
import { LanceDBClient } from "../../src/data/lancedb";
import { makeTestDb, type TestDb } from "../helpers";

jest.setTimeout(60000);

describe("ProfileStore - Integration", () => {
  let t: TestDb;
  let store: ProfileStore;
  let table: any;

  beforeAll(async () => {
    t = await makeTestDb();
    store = new ProfileStore(t.db);
    await store.init();
  });

  afterAll(async () => {
    await t.cleanup();
  });

  beforeEach(async () => {
    table = await t.db.openTable("profiles");
    await table.delete("true"); // 每个用例从空表开始，互不干扰
  });

  /** 每次都用新打开的 table 句柄更新，避免旧句柄看不到之后 add 的行 */
  const updateRows = async (where: string, values: Record<string, any>) => {
    const tbl = await t.db.openTable("profiles");
    await (tbl as any).update({ where, values });
  };

  /** 把某个 key 的 state 改成 active（新 facet 默认是 provisional） */
  const activate = (key: string) => updateRows(`key = '${key}'`, { state: "active" });

  it("init() 对已存在的表幂等", async () => {
    await expect(store.init()).resolves.toBeUndefined();
    await expect(store.init()).resolves.toBeUndefined();
  });

  it("init() 遇到非「表不存在」错误时原样抛出", async () => {
    const broken = {
      openTable: async () => { throw new Error("permission denied"); },
    } as unknown as LanceDBClient;

    await expect(new ProfileStore(broken).init()).rejects.toThrow("permission denied");
  });

  it("init() 在表不存在时建表，建好后可以立即读写", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-init-"));
    const db = new LanceDBClient({ dbPath: dir });
    try {
      await db.connect(); // 只连接、不 init：profiles 表不存在
      const fresh = new ProfileStore(db);
      await fresh.init();
      await fresh.init(); // 第二次走「已存在」分支

      await fresh.upsert({ facetType: "skill", key: "python", value: "熟练" });
      const facet = await fresh.getByKey("python");
      expect(facet).not.toBeNull();
      expect(facet!.value).toBe("熟练");
    } finally {
      await db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("upsert 新 facet：默认 provisional/auto、evidence=1、stability=0.1", async () => {
    await store.upsert({ facetType: "preference", key: "code-style", value: "2-space indent" });

    const f = await store.getByKey("code-style");
    expect(f).not.toBeNull();
    expect(f).toMatchObject({
      facetType: "preference",
      key: "code-style",
      value: "2-space indent",
      evidenceCount: 1,
      state: "provisional",
      userState: "auto",
    });
    expect(f!.stability).toBeCloseTo(0.1);
    expect(f!.confidence).toBeCloseTo(0.7);
    expect(f!.firstSeenAt).toBeGreaterThan(0);
    expect(f!.lastSeenAt).toBeGreaterThanOrEqual(f!.firstSeenAt);
    expect(f!.id).toEqual(expect.any(String));
  });

  it("upsert 已存在的 key：evidence 累加、stability 重算、lastSeenAt 更新", async () => {
    await store.upsert({ facetType: "preference", key: "editor", value: "Vim" });
    const before = (await store.getByKey("editor"))!;

    await store.upsert({ facetType: "preference", key: "editor", value: "Vim" });
    const after = (await store.getByKey("editor"))!;

    expect(after.evidenceCount).toBe(2);
    expect(after.stability).toBeGreaterThan(before.stability);
    expect(after.lastSeenAt).toBeGreaterThanOrEqual(before.lastSeenAt);
    expect(await store.getAll()).toHaveLength(1); // 更新而不是插入新行
  });

  it("upsert 置信度更高才覆盖 value，confidence 取历史最大值", async () => {
    await store.upsert({ facetType: "skill", key: "lang", value: "A", confidence: 0.6 });

    await store.upsert({ facetType: "skill", key: "lang", value: "B", confidence: 0.9 });
    let f = (await store.getByKey("lang"))!;
    expect(f.value).toBe("B");
    expect(f.confidence).toBeCloseTo(0.9);

    await store.upsert({ facetType: "skill", key: "lang", value: "C", confidence: 0.5 });
    f = (await store.getByKey("lang"))!;
    expect(f.value).toBe("B"); // 置信度更低，不覆盖
    expect(f.confidence).toBeCloseTo(0.9);
    expect(f.evidenceCount).toBe(3);
  });

  it("upsert 对含单引号的 key/value 存的是转义文本（getByKey 已知查不回）", async () => {
    await store.upsert({ facetType: "context", key: "o'brien", value: "it's fine" });

    // 存储的是转义后的文本（读回时不会反转义）
    const stored = (await store.getAll()).find(f => f.key.includes("brien"))!;
    expect(stored.key).toBe("o''brien");
    expect(stored.value).toBe("it''s fine");

    // 已知问题：查询侧又转义了一次，双单引号的 key 用 getByKey 查不回来
    expect(await store.getByKey("o'brien")).toBeNull();
  });

  it("upsert 在底层表不可用时抛出原始错误", async () => {
    const broken = {
      openTable: async () => { throw new Error("no table"); },
    } as unknown as LanceDBClient;

    await expect(
      new ProfileStore(broken).upsert({ facetType: "skill", key: "x", value: "y" })
    ).rejects.toThrow("no table");
  });

  it("getByKey 不存在时返回 null", async () => {
    expect(await store.getByKey("never-existed")).toBeNull();
  });

  it("getActive 只返回 state=active 且未被 forgotten 的 facet", async () => {
    await store.upsert({ facetType: "role", key: "r1", value: "v1" });
    await store.upsert({ facetType: "role", key: "r2", value: "v2" });
    await store.upsert({ facetType: "role", key: "r3", value: "v3" });
    await activate("r1");
    await updateRows("key = 'r2'", { state: "active", user_state: "forgotten" });

    const active = await store.getActive();
    expect(active.map(f => f.key)).toEqual(["r1"]);
    expect((await store.getAll()).map(f => f.key).sort()).toEqual(["r1", "r2", "r3"]);
  });

  it("setUserState 写入 pinned / forgotten，forgotten 后 getActive 不再返回", async () => {
    await store.upsert({ facetType: "role", key: "who", value: "dev" });
    await activate("who");

    await store.setUserState("who", "pinned");
    expect((await store.getByKey("who"))!.userState).toBe("pinned");

    await store.setUserState("who", "forgotten");
    expect((await store.getByKey("who"))!.userState).toBe("forgotten");
    expect((await store.getActive()).map(f => f.key)).not.toContain("who");
  });

  it("getByType 只返回该类型 active 的 facet，按 stability 降序", async () => {
    await store.upsert({ facetType: "preference", key: "p-once", value: "x" }); // stability 0.1
    await store.upsert({ facetType: "preference", key: "p-twice", value: "x" });
    await store.upsert({ facetType: "preference", key: "p-twice", value: "x" }); // stability ~0.29
    await store.upsert({ facetType: "preference", key: "p-provisional", value: "x" });
    await activate("p-once");
    await activate("p-twice");

    const prefs = await store.getByType("preference");
    expect(prefs.map(f => f.key)).toEqual(["p-twice", "p-once"]);
    expect(await store.getByType("personality")).toEqual([]);
  });

  it("getAll 按 lastSeenAt 降序", async () => {
    await store.upsert({ facetType: "context", key: "older", value: "x" });
    await new Promise(r => setTimeout(r, 10));
    await store.upsert({ facetType: "context", key: "newer", value: "x" });

    const all = await store.getAll();
    expect(all.map(f => f.key)).toEqual(["newer", "older"]);
  });

  it("pruneBelowStability 只把低稳定性的 provisional/candidate 标成 dropped", async () => {
    await store.upsert({ facetType: "context", key: "low", value: "x" }); // stability 0.1
    await store.upsert({ facetType: "context", key: "active-low", value: "x" });
    await activate("active-low");

    expect(await store.pruneBelowStability(0.3)).toBe(1);
    expect((await store.getByKey("low"))!.state).toBe("dropped");
    expect((await store.getByKey("active-low"))!.state).toBe("active");

    // 已 dropped 的行不再被重复统计
    expect(await store.pruneBelowStability(0.3)).toBe(0);
  });

  it("pruneBelowStability 默认阈值 0.3：没有低稳定性行时返回 0", async () => {
    await store.upsert({ facetType: "context", key: "stable", value: "x" });
    await activate("stable");
    expect(await store.pruneBelowStability()).toBe(0);
  });

  it("upsertBatch 逐条 upsert，同一批内重复 key 也会累加 evidence", async () => {
    await store.upsertBatch([
      { facetType: "skill", key: "ts", value: "good" },
      { facetType: "skill", key: "go", value: "ok" },
      { facetType: "skill", key: "ts", value: "good" },
    ]);

    expect(await store.getAll()).toHaveLength(2);
    expect((await store.getByKey("ts"))!.evidenceCount).toBe(2);
    expect((await store.getByKey("go"))!.evidenceCount).toBe(1);
  });

  it("renderContext 空数组返回空串，并按类型分组渲染", () => {
    expect(store.renderContext([])).toBe("");

    const base: Omit<ProfileFacet, "facetType" | "key" | "value"> = {
      id: "1",
      confidence: 0.9,
      evidenceCount: 1,
      stability: 0.5,
      state: "active",
      userState: "auto",
      firstSeenAt: 0,
      lastSeenAt: 0,
    };
    const md = store.renderContext([
      { ...base, facetType: "preference", key: "pref/editor", value: "Vim" },
      { ...base, facetType: "role", key: "role/dev", value: "engineer" },
    ]);

    expect(md).toContain("--- User Profile ---");
    expect(md).toContain("### Role / Identity");
    expect(md).toContain("- role/dev: engineer");
    expect(md).toContain("### Preferences");
    expect(md).toContain("- pref/editor: Vim");
    expect(md.indexOf("### Role / Identity")).toBeLessThan(md.indexOf("### Preferences"));
  });

  it("renderContext 每类有条数上限（preference 最多 10 条）", () => {
    const facets: ProfileFacet[] = Array.from({ length: 12 }, (_, i) => ({
      id: `id-${i}`,
      facetType: "preference" as FacetType,
      key: `p/${i}`,
      value: `v${i}`,
      confidence: 0.9,
      evidenceCount: 1,
      stability: 0.5,
      state: "active",
      userState: "auto",
      firstSeenAt: 0,
      lastSeenAt: 0,
    }));

    const md = store.renderContext(facets);
    const bulletLines = md.split("\n").filter(l => l.startsWith("- "));
    expect(bulletLines).toHaveLength(10);
    expect(md).toContain("- p/9: v9");
    expect(md).not.toContain("- p/10: v10");
  });

  it("renderContext 渲染 skill/personality/context 三类分组", () => {
    const base: Omit<ProfileFacet, "facetType" | "key" | "value"> = {
      id: "1",
      confidence: 0.9,
      evidenceCount: 1,
      stability: 0.5,
      state: "active",
      userState: "auto",
      firstSeenAt: 0,
      lastSeenAt: 0,
    };
    const md = store.renderContext([
      { ...base, facetType: "skill", key: "skill/ts", value: "TypeScript" },
      { ...base, facetType: "personality", key: "traits/calm", value: "calm" },
      { ...base, facetType: "context", key: "ctx/city", value: "Shanghai" },
    ]);

    expect(md).toContain("### Skills / Tech Stack");
    expect(md).toContain("- skill/ts: TypeScript");
    expect(md).toContain("### Personality");
    expect(md).toContain("- traits/calm: calm");
    expect(md).toContain("### Context");
    expect(md).toContain("- ctx/city: Shanghai");
  });

  it("extractFacetsFromMemory 覆盖 location/profession/favorite/habit/tech-stack 规则", () => {
    const facets = store.extractFacetsFromMemory(
      "i'm based in Shanghai. i'm a software engineer. My favorite editor is Vim. I usually write tests. uses Kubernetes."
    );
    const keys = facets.map(f => f.key);

    expect(keys).toEqual(
      expect.arrayContaining([
        "location/Shanghai",
        "profession/a software engineer",
        "preference/Vim",
        "habit/tests",
        "tech-stack/Kubernetes",
      ])
    );
  });

  it("extractFacetsFromMemory 用正则提取 role/preference/skill", () => {
    const facets = store.extractFacetsFromMemory(
      "My name is Alice. I prefer using tabs. I'm good at debugging."
    );

    expect(facets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ facetType: "role", key: "name/Alice", value: "Alice" }),
        expect.objectContaining({ facetType: "preference", key: "preference/tabs", value: "tabs" }),
        expect.objectContaining({ facetType: "skill", key: "skill/debugging", value: "debugging" }),
      ])
    );
    for (const f of facets) {
      expect(f.confidence).toBe(0.6); // 启发式提取固定置信度
      expect(f.key).toMatch(/^(name|preference|skill)\//);
    }
  });

  it("extractFacetsFromMemory 跳过太短的值，无匹配返回空数组", () => {
    const short = store.extractFacetsFromMemory("My name is A.");
    expect(short.filter(f => f.key.startsWith("name/"))).toEqual([]);

    expect(store.extractFacetsFromMemory("今天天气不错")).toEqual([]);
  });

  it("extractAndUpsertFromMemories 返回提取条数，并把 facet 写进库（provisional）", async () => {
    const count = await store.extractAndUpsertFromMemories([
      { id: "m1", content: "My name is Bob." },
      { id: "m2", content: "这句话里没有任何可提取的 facet" },
    ]);

    expect(count).toBe(1);
    const f = await store.getByKey("name/Bob");
    expect(f).not.toBeNull();
    expect(f!.state).toBe("provisional");
    expect(f!.facetType).toBe("role");
  });
});
