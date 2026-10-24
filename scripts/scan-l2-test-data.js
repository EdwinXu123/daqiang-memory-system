#!/usr/bin/env node
/** 列 L2 里的测试数据（只读，人工确认用） */
const lancedb = require('@lancedb/lancedb');
const DB = '/Users/edwin/Project/memory-system/data/raw_fragments_db.lance';

// 严格：内容本身就是测试动作，无信息价值
const STRICT = /^(test\b|test[-_ ]|直接插入测试|系统自检[- ]|健康检查测试|测试存储功能|测试修复后能否?保存|测试记忆系统|测试hook读写)/i;

(async () => {
  const db = await lancedb.connect(DB);
  const t = await db.openTable('refined_memory');
  const rows = await t.query().where('true').toArray();

  const strict = rows.filter(r => STRICT.test(String(r.content || '').trim()));
  const loose = rows.filter(r => !strict.includes(r) && /test|测试|自检/i.test(String(r.content)));

  console.log(`L2 总数 ${rows.length}`);
  console.log(`\n=== 明确测试数据: ${strict.length} 条 ===`);
  strict.forEach((r, i) => {
    console.log(`  ${i + 1}. [${r.score}分] id=${r.id}`);
    console.log(`     ${JSON.stringify(String(r.content).substring(0, 100))}`);
  });

  console.log(`\n=== 含测试字样但是正常内容: ${loose.length} 条（不动） ===`);
  loose.slice(0, 8).forEach((r, i) => {
    console.log(`  ${i + 1}. [${r.score}分] ${String(r.content).substring(0, 70).replace(/\n/g, ' ')}`);
  });
  if (loose.length > 8) console.log(`  ... 还有 ${loose.length - 8} 条`);

  require('fs').writeFileSync(
    require('path').join(__dirname, '..', 'data', 'l2_test_memories.json'),
    JSON.stringify(strict.map(r => ({ id: r.id, content: String(r.content), score: r.score })), null, 2)
  );
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
