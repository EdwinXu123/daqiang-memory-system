#!/usr/bin/env node
/** 宽扫描：列出所有含测试痕迹的碎片，人工判断哪些是真空数据（只读） */
const lancedb = require('@lancedb/lancedb');
const DB = '/Users/edwin/Project/memory-system/data/raw_fragments_db.lance';

(async () => {
  const db = await lancedb.connect(DB);
  const t = await db.openTable('raw_fragments');
  const rows = await t.query().where('true').toArray();

  const hits = rows.filter(r => {
    const c = String(r.content || '');
    return /test|测试|自检|健康检查/i.test(c);
  });

  console.log(`碎片总数 ${rows.length}，含测试字样 ${hits.length} 条\n`);

  // 按内容长度排序，短的多半是测试数据
  hits.sort((a, b) => String(a.content).length - String(b.content).length);

  // 分类：明显测试 vs 需要人看
  const obvious = hits.filter(r => {
    const c = String(r.content).trim();
    return /^(test\b|test[-_ ]|测试|直接插入测试|系统自检|健康检查测试)/i.test(c) && c.length < 40;
  });
  const other = hits.filter(r => !obvious.includes(r));

  console.log(`=== 明显测试数据（短且以测试词开头）: ${obvious.length} 条 ===`);
  obvious.forEach((r, i) => {
    console.log(`  ${i + 1}. [${String(r.content).length}字] ${JSON.stringify(String(r.content))}`);
  });

  console.log(`\n=== 需要人看的（长内容或测试词在中间）: ${other.length} 条 ===`);
  other.slice(0, 15).forEach((r, i) => {
    console.log(`  ${i + 1}. [${String(r.content).length}字] ${String(r.content).substring(0, 90).replace(/\n/g, ' ')}`);
  });
  if (other.length > 15) console.log(`  ... 还有 ${other.length - 15} 条`);
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
