#!/usr/bin/env node
/** 按精确 ID 删除 L3 归档层的测试数据。用法: node scripts/delete-l3-test.js [--apply] */
const lancedb = require('@lancedb/lancedb');
const fs = require('fs');
const path = require('path');

const DB = '/Users/edwin/Project/memory-system/data/raw_fragments_db.lance';
const LIST = path.join(__dirname, '..', 'data', 'l3_test_data.json');
const APPLY = process.argv.includes('--apply');

(async () => {
  const targets = JSON.parse(fs.readFileSync(LIST, 'utf-8'));
  const db = await lancedb.connect(DB);
  const t = await db.openTable('archived_memory');
  const before = await t.countRows();

  const idSet = new Set(targets.map(x => x.id));
  const all = await t.query().where('true').toArray();
  const found = all.filter(r => idSet.has(String(r.id)));
  console.log(`待删 ${targets.length} 条，库中命中 ${found.length} 条`);
  console.log('样本:');
  found.slice(0, 5).forEach(r => console.log(`  [${r.score}分] ${JSON.stringify(String(r.content).substring(0, 60))}`));

  if (!APPLY) { console.log('\n[只报告] 加 --apply 才删'); return; }

  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const backupPath = path.join(__dirname, '..', 'data', `l3_test_backup_${stamp}.json`);
  fs.writeFileSync(backupPath, JSON.stringify(found.map(r => ({
    id: r.id, content: String(r.content), score: r.score,
    reason: r.reason, demotedAt: Number(r.demotedAt),
  })), null, 2), 'utf-8');
  console.log(`\n已备份到 ${backupPath}`);

  let ok = 0;
  for (const r of found) {
    try { await t.delete(`id = '${String(r.id).replace(/'/g, "''")}'`); ok++; }
    catch (e) { console.warn(`失败 ${r.id}: ${e.message}`); }
  }
  console.log(`已删 ${ok} 条：L3 ${before} → ${await t.countRows()}`);
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
