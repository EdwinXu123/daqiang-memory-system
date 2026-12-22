// L2 失效审计：按分钟聚簇列出 refined_memory 里被标失效(invalidAt)的记忆
// 用法: cd ~/Project/memory-system && node <此文件> [关键词]
// 判定: 同一分钟几十条、间隔 ~0.1s = 批量盖章(多为误杀); 零星几条 = LLM supersede 逐条判定
const ROOT = require("path").join(process.env.MEMORY_SYSTEM_ROOT || require("os").homedir() + "/Project/memory-system");
const lancedb = require(ROOT + "/node_modules/@lancedb/lancedb");

(async () => {
  const db = await lancedb.connect(ROOT + "/data/raw_fragments_db.lance");
  const rows = await (await db.openTable("refined_memory")).query().toArray();
  const invalid = rows.filter(r => r.invalidAt);
  console.log(`L2 共 ${rows.length} 条：有效 ${rows.length - invalid.length}，失效 ${invalid.length}`);

  const groups = new Map();
  for (const r of invalid) {
    const key = new Date(Number(r.invalidAt)).toISOString().slice(0, 16); // UTC 分钟
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  const kw = process.argv[2];
  [...groups.entries()].sort().forEach(([k, list]) => {
    const cst = new Date(new Date(k + ":00Z").getTime() + 8 * 3600e3)
      .toISOString().slice(0, 16).replace("T", " ");
    console.log(`\n== ${cst} CST · ${list.length} 条${list.length >= 10 ? "  ⚠ 批量盖章" : ""}`);
    list
      .sort((a, b) => Number(a.invalidAt) - Number(b.invalidAt))
      .forEach(r => {
        const content = String(r.content);
        if (kw && !content.includes(kw)) return;
        console.log(`  - [${new Date(Number(r.invalidAt)).toISOString().slice(11, 23)}] ${content.slice(0, 140).replace(/\n/g, " | ")}`);
      });
  });
})();
