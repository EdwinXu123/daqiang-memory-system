/**
 * 真库副本全表冒烟：add → 读回 → 更新 / 标记 / 搜索 / 删除。
 * 只在 data/raw_fragments_db.lance 的副本上跑，不碰真库。
 * 用法: node scripts/smoke-db-copy.js <副本路径>
 */
const ROOT = require("path").join(__dirname, "..", "dist");
const { LanceDBClient, FragmentStore, MemoryStore, ArchiveStore, EventStore, ProfileStore } = require(ROOT + "/index.js");
const { ResourceStore } = require(ROOT + "/data/resource-store.js");
const { SkillStore } = require(ROOT + "/data/skill-store.js");
const { FragmentSignalStore } = require(ROOT + "/data/fragment-signals.js");

const DB = process.argv[2];
const PROD = require("path").join(__dirname, "..", "data", "raw_fragments_db.lance");
if (!DB || require("path").resolve(DB) === PROD) {
  console.error("用法: node scripts/smoke-db-copy.js <真库副本路径>（禁止直接指向真库）");
  process.exit(1);
}
const EMB = new Array(1024).fill(0.1);
const made = {};

(async () => {
  const db = new LanceDBClient({ dbPath: DB });
  await db.connect();

  const results = [];
  const run = async (name, fn) => {
    try {
      const v = await fn();
      results.push([name, "OK", String(v).slice(0, 90)]);
    } catch (e) {
      results.push([name, "FAIL", e.message]);
    }
  };

  // ---------- 第一阶段：写入 + 读回 ----------
  await run("fragments.add", async () => {
    const s = new FragmentStore(db);
    const id = await s.add({ content: "smoke fragment", embedding: EMB, sessionId: "smoke", from: "user", agent: "smoke" });
    if (!(await s.getById(id))) throw new Error("读回为 null");
    made.fragment = id;
    return id;
  });

  await run("memory.add", async () => {
    const s = new MemoryStore(db);
    const id = await s.add({ content: "smoke memory", embedding: EMB, score: 5 });
    if (!(await s.getById(id))) throw new Error("读回为 null");
    made.memory = id;
    return id;
  });

  await run("memory.addBatch", async () => {
    const s = new MemoryStore(db);
    const ids = await s.addBatch([
      { content: "smoke memory batch 1", embedding: EMB, score: 5 },
      { content: "smoke memory batch 2", embedding: EMB, score: 6 },
    ]);
    if (ids.length !== 2) throw new Error("返回 id 数不对: " + ids.length);
    made.memoryBatch = ids;
    return ids.join(",");
  });

  await run("archive.add", async () => {
    const s = new ArchiveStore(db);
    const id = await s.add({ content: "smoke archive", embedding: EMB, score: 3, reason: "smoke", originalScore: 5 });
    if (!(await s.getById(id))) throw new Error("读回为 null");
    made.archive = id;
    return id;
  });

  await run("event.add", async () => {
    const s = new EventStore(db);
    await s.init();
    const id = await s.add({ eventType: "fact", content: "smoke event", confidence: 0.9, sourceFragmentIds: [], createdAt: Date.now() });
    if (!(await s.getById(id))) throw new Error("读回为 null");
    made.event = id;
    return id;
  });

  await run("profile.upsert", async () => {
    const s = new ProfileStore(db);
    await s.init();
    await s.upsert({ facetType: "preference", key: "smoke/key", value: "smoke value", confidence: 0.9 });
    const r = await s.getByKey("smoke/key", "preference");
    if (!r) throw new Error("读回为 null");
    return r.id;
  });

  await run("resource.add", async () => {
    const s = new ResourceStore(db);
    const id = await s.add({ title: "smoke", content: "smoke resource", embedding: EMB, score: 5, tags: ["t"], resourceType: "doc" });
    const r = await s.getById(id);
    if (!r) throw new Error("读回为 null");
    made.resource = id;
    return `${id} title=${r.title} tags=${JSON.stringify(r.tags)}`;
  });

  await run("skill.add", async () => {
    const s = new SkillStore(db);
    const id = await s.add({ name: "smoke", description: "d", category: "other", content: "smoke skill", embedding: EMB });
    if (!(await s.getById(id))) throw new Error("读回为 null");
    made.skill = id;
    return id;
  });

  await run("signal.add", async () => {
    const s = new FragmentSignalStore(db);
    const id = await s.add({ fragmentId: made.fragment ?? "smoke-frag", query: "q", relevanceScore: 0.5, sessionKey: "smoke" });
    return id;
  });

  // ---------- 第二阶段：更新 / 标记 / 搜索 / 删除 ----------
  await run("fragments.markDreamed", async () => {
    await new FragmentStore(db).markDreamed([made.fragment]);
    return "ok";
  });

  await run("fragments.markFailed", async () => {
    await new FragmentStore(db).markFailed([made.fragment]);
    return "ok";
  });

  await run("fragments.search", async () => {
    const r = await new FragmentStore(db).search(EMB, 5);
    return `hits=${r.length}`;
  });

  await run("fragments.deleteByIds", async () => {
    const n = await new FragmentStore(db).deleteByIds([made.fragment]);
    return `deleted=${n}`;
  });

  await run("memory.update", async () => {
    const s = new MemoryStore(db);
    const m = await s.getById(made.memory);
    m.content = "smoke memory updated";
    await s.update(m);
    const again = await s.getById(made.memory);
    if (again.content !== "smoke memory updated") throw new Error("更新没生效: " + again.content);
    return "ok";
  });

  await run("memory.search", async () => {
    const r = await new MemoryStore(db).search(EMB, 5);
    return `hits=${r.length}`;
  });

  await run("memory.markInvalid", async () => {
    const s = new MemoryStore(db);
    await s.markInvalid(made.memory);
    const inv = await s.listInvalid();
    if (!inv.some(m => m.id === made.memory)) throw new Error("listInvalid 里没有");
    return "ok";
  });

  await run("memory.deleteBatch", async () => {
    await new MemoryStore(db).deleteBatch(made.memoryBatch);
    return "ok";
  });

  await run("archive.updateReferenceTime", async () => {
    await new ArchiveStore(db).updateReferenceTime(made.archive);
    return "ok";
  });

  await run("archive.search", async () => {
    const r = await new ArchiveStore(db).search(EMB, "smoke", 5);
    return `hits=${r.length}`;
  });

  await run("archive.delete", async () => {
    await new ArchiveStore(db).delete(made.archive);
    return "ok";
  });

  await run("event.search", async () => {
    const r = await new EventStore(db).search("smoke", 5);
    return `hits=${r.length}`;
  });

  await run("event.getByType", async () => {
    const r = await new EventStore(db).getByType("fact");
    return `hits=${r.length}`;
  });

  await run("profile.setUserState", async () => {
    await new ProfileStore(db).setUserState("smoke/key", "pinned", "preference");
    return "ok";
  });

  await run("resource.search", async () => {
    const r = await new ResourceStore(db).search(EMB, 5);
    return `hits=${r.length}`;
  });

  await run("skill.search+incrementUsage", async () => {
    const s = new SkillStore(db);
    const r = await s.search(EMB, 5);
    await s.incrementUsage(made.skill);
    return `hits=${r.length}`;
  });

  await run("signal.getSignalStats", async () => {
    const s = await new FragmentSignalStore(db).getSignalStats("smoke-frag");
    return JSON.stringify(s).slice(0, 60);
  });

  await db.close();

  console.log("\n===== SMOKE RESULTS =====");
  for (const r of results) console.log(r.join(" | "));
  const failed = results.filter(r => r[1] === "FAIL").length;
  console.log(`===== ${results.length - failed}/${results.length} passed =====`);
  if (failed) process.exitCode = 1;
})().catch(e => { console.error("FATAL", e); process.exitCode = 1; });
