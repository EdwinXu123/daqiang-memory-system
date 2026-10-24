#!/usr/bin/env node
/**
 * 按精确 ID 删除测试碎片（不用模式匹配，避免误杀）
 * 用法: node scripts/delete-test-fragments.js [--apply]
 */
const lancedb = require('@lancedb/lancedb');
const fs = require('fs');
const path = require('path');

const DB = '/Users/edwin/Project/memory-system/data/raw_fragments_db.lance';
const LIST = path.join(__dirname, '..', 'data', 'test_fragments_to_delete.json');
const APPLY = process.argv.includes('--apply');

(async () => {
  if (!fs.existsSync(LIST)) {
    console.error(`找不到 id 列表: ${LIST}（先跑 list-test-fragments.js）`);
    process.exitCode = 1;
    return;
  }
  const targets = JSON.parse(fs.readFileSync(LIST, 'utf-8'));
  console.log(`待删 ${targets.length} 条\n`);

  const db = await lancedb.connect(DB);
  const t = await db.openTable('raw_fragments');
  const before = await t.countRows();

  // 删除前再次核对：确认这些 id 的内容确实是测试数据
  const all = await t.query().where('true').toArray();
  const idSet = new Set(targets.map(x => x.id));
  const found = all.filter(r => idSet.has(String(r.id)));
  console.log(`在库中核对到 ${found.length} 条：`);
  found.forEach(r => console.log(`  [${r.id}] ${JSON.stringify(String(r.content))}`));

  if (found.length !== targets.length) {
    console.log(`\n⚠ 数量不一致（列表 ${targets.length} / 库中 ${found.length}），可能有已被删的，继续按实际命中处理`);
  }

  if (!APPLY) {
    console.log('\n[只报告] 加 --apply 才会真删');
    return;
  }

  // 备份完整记录
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const backupPath = path.join(__dirname, '..', 'data', `test_fragments_backup_${stamp}.json`);
  fs.writeFileSync(backupPath, JSON.stringify(found.map(r => ({
    id: r.id,
    content: String(r.content),
    timestamp: Number(r.timestamp),
    is_dreamed: r.is_dreamed,
    sessionId: r.sessionId,
  })), null, 2), 'utf-8');
  console.log(`\n已备份到 ${backupPath}`);

  let ok = 0, fail = 0;
  for (const r of found) {
    try {
      await t.delete(`id = '${String(r.id).replace(/'/g, "''")}'`);
      ok++;
    } catch (e) {
      fail++;
      console.warn(`删除失败 ${r.id}: ${e.message}`);
    }
  }

  const after = await t.countRows();
  console.log(`\n已删 ${ok} 条${fail ? `，失败 ${fail}` : ''}：碎片 ${before} → ${after}`);
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
