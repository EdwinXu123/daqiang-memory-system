/**
 * 真库副本全表冒烟：每条写路径 add → 读回。
 * 只在 data/raw_fragments_db.lance 的副本上跑，不碰真库。
 */
const ROOT = "/Users/edwin/Project/memory-system/dist";
const { LanceDBClient, FragmentStore, MemoryStore, ArchiveStore, EventStore, ProfileStore } = require(ROOT + "/index.js");
const { ResourceStore } = require(ROOT + "/data/resource-store.js");
const { SkillStore } = require(ROOT + "/data/skill-store.js");
const { FragmentSignalStore } = require(ROOT + "/data/fragment-signals.js");

const DB = process.argv[2];
const PROD = "/Users/edwin/Project/memory-system/data/raw_fragments_db.lance";
if (!DB || require("path").resolve(DB) === PROD) {
  console.error("用法: node scripts/smoke-db-copy.js <真库副本路径>（禁止直接指向真库）");
  process.exit(1);
}
const EMB = new Array(1024).fill(0.1);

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

  await run("fragments.add", async () => {
    const s = new FragmentStore(db);
    const id = await s.add({ content: "smoke fragment", embedding: EMB, sessionId: "smoke", from: "user", agent: "smoke" });
    if (!(await s.getById(id))) throw new Error("读回为 null");
    return id;
  });

  await run("memory.add", async () => {
    const s = new MemoryStore(db);
    const id = await s.add({ content: "smoke memory", embedding: EMB, score: 5 });
    if (!(await s.getById(id))) throw new Error("读回为 null");
    return id;
  });

  await run("memory.addBatch", async () => {
    const s = new MemoryStore(db);
    const ids = await s.addBatch([
      { content: "smoke memory batch 1", embedding: EMB, score: 5 },
      { content: "smoke memory batch 2", embedding: EMB, score: 6 },
    ]);
    if (ids.length !== 2) throw new Error("返回 id 数不对: " + ids.length);
    return ids.join(",");
  });

  await run("archive.add", async () => {
    const s = new ArchiveStore(db);
    const id = await s.add({ content: "smoke archive", embedding: EMB, score: 3, reason: "smoke", originalScore: 5 });
    if (!(await s.getById(id))) throw new Error("读回为 null");
    return id;
  });

  await run("event.add", async () => {
    const s = new EventStore(db);
    await s.init();
    const id = await s.add({ eventType: "fact", content: "smoke event", confidence: 0.9, sourceFragmentIds: [], createdAt: Date.now() });
    if (!(await s.getById(id))) throw new Error("读回为 null");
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
    return `${id} title=${r.title} tags=${JSON.stringify(r.tags)}`;
  });

  await run("skill.add", async () => {
    const s = new SkillStore(db);
    const id = await s.add({ name: "smoke", description: "d", category: "other", content: "smoke skill", embedding: EMB });
    if (!(await s.getById(id))) throw new Error("读回为 null");
    return id;
  });

  await run("signal.add", async () => {
    const s = new FragmentSignalStore(db);
    const id = await s.add({ fragmentId: "smoke-frag", query: "q", relevanceScore: 0.5, sessionKey: "smoke" });
    return id;
  });

  await db.close();

  console.log("\n===== SMOKE RESULTS =====");
  for (const r of results) console.log(r.join(" | "));
  const failed = results.filter(r => r[1] === "FAIL").length;
  console.log(`===== ${results.length - failed}/${results.length} passed =====`);
  if (failed) process.exitCode = 1;
})().catch(e => { console.error("FATAL", e); process.exitCode = 1; });
