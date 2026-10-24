#!/usr/bin/env node
/** 列出 L4 里疑似测试碎片，供人工确认（只读，不删） */
const lancedb = require('@lancedb/lancedb');
const DB = '/Users/edwin/Project/memory-system/data/raw_fragments_db.lance';

// 只认明确的测试痕迹，不用宽泛关键词
const PATTERN = /^(test\b|test[-_ ]|测试|系统自检-|健康检查测试|直接插入测试|测试存储功能|测试修复后能否保存|测试hook读写)/i;

(async () => {
  const db = await lancedb.connect(DB);
  const t = await db.openTable('raw_fragments');
  const rows = await t.query().where('true').toArray();

  const hits = rows.filter(r => PATTERN.test(String(r.content || '').trim()));
  console.log(`碎片总数 ${rows.length}，疑似测试 ${hits.length} 条\n`);

  hits.sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
  hits.forEach((r, i) => {
    const ts = Number(r.timestamp) || 0;
    console.log(`[${i + 1}] id=${r.id}`);
    console.log(`    内容: ${JSON.stringify(String(r.content))}`);
    console.log(`    时间: ${ts ? new Date(ts).toLocaleString('zh-CN') : '?'} | dreamed=${r.is_dreamed} | failed=${r.is_failed}`);
  });

  // 输出 id 列表，供脚本精确删除
  require('fs').writeFileSync(
    require('path').join(__dirname, '..', 'data', 'test_fragments_to_delete.json'),
    JSON.stringify(hits.map(r => ({ id: r.id, content: String(r.content) })), null, 2)
  );
  console.log(`\nid 列表已写入 data/test_fragments_to_delete.json`);
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
