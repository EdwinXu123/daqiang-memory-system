#!/usr/bin/env node
/** 分类扫描 L3 归档层的测试数据：明显垃圾 vs 含真实信息（只读） */
const lancedb = require('@lancedb/lancedb');
const DB = '/Users/edwin/Project/memory-system/data/raw_fragments_db.lance';

// 明显垃圾：内容本身就是测试动作 / 空壳 / 模型拒绝回复（优先判断）
const JUNK = /^(test\b|test[-_ ]|测试记忆系统|测试存储功能|测试hook读写|测试 hook 读写|测试修复后能否?保存|测试记忆：|系统自检[- ]|健康检查测试|直接插入测试|测试记忆存取|今天测试记忆系统修复结果$|无法提炼|无法从该对话片段中提炼)/i;
// 含真实信息（只在没被判为垃圾时才考虑保留）
const REAL = /测试环境|测试脚本|测试验证|测试取得|测试发现|测试通过|测试出/;

(async () => {
  const db = await lancedb.connect(DB);
  const t = await db.openTable('archived_memory');
  const rows = await t.query().where('true').toArray();

  const junk = [], real = [];
  for (const r of rows) {
    const c = String(r.content || '').trim();
    if (!/test|测试|自检|健康检查/i.test(c)) continue;
    if (JUNK.test(c)) { junk.push(r); continue; }
    // JSON 壳：短且内容就是测试标记的算垃圾；长壳可能包着真实信息，保守保留
    if (/^[{[]/.test(c)) {
      if (c.length < 150) { junk.push(r); continue; }
      real.push(r); continue;
    }
    if (REAL.test(c)) { real.push(r); continue; }
    real.push(r); // 拿不准的一律归到"保留"侧
  }

  console.log(`L3 总数 ${rows.length}`);
  console.log(`\n=== 明显垃圾: ${junk.length} 条 ===`);
  junk.forEach((r, i) => console.log(`  ${i + 1}. [${r.score}分] ${JSON.stringify(String(r.content).substring(0, 70))}`));

  console.log(`\n=== 含真实信息（保留，共 ${real.length} 条，显示前 6） ===`);
  real.slice(0, 6).forEach((r, i) => console.log(`  ${i + 1}. [${r.score}分] ${String(r.content).substring(0, 60).replace(/\n/g, ' ')}`));

  require('fs').writeFileSync(
    require('path').join(__dirname, '..', 'data', 'l3_test_data.json'),
    JSON.stringify(junk.map(r => ({ id: r.id, content: String(r.content), score: r.score })), null, 2)
  );
  console.log(`\n待删 id 已写入 data/l3_test_data.json`);
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
