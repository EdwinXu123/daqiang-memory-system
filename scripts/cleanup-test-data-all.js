#!/usr/bin/env node
/**
 * 三层统一清理测试数据。用法: node scripts/cleanup-test-data-all.js [--apply]
 *
 * 判断原则：只删「内容本身就是一个测试动作」的短记录。
 * 含技术信息的（测试环境/测试脚本/测试验证/测试发现/测试取得…）一律保留。
 */
const lancedb = require('@lancedb/lancedb');
const fs = require('fs');
const path = require('path');

const DB = '/Users/edwin/Project/memory-system/data/raw_fragments_db.lance';
const APPLY = process.argv.includes('--apply');
const TABLES = ['raw_fragments', 'refined_memory', 'archived_memory'];

/** 判定：内容本身是测试动作（无信息价值） */
function isTestJunk(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (!/test|测试|自检|健康检查/i.test(s)) return false;

  // 含技术信息的一律保留
  if (/测试环境|测试脚本|测试验证|测试发现|测试取得|测试通过|测试出|测试后确认|测试结果|测试覆盖/.test(s)) return false;

  // JSON 壳：短壳 + 含测试标记 → 垃圾
  if (/^[{[]/.test(s)) return s.length < 150;

  if (s.length > 40) return false;                 // 长的基本有内容

  if (/^(test\b|test[-_ ]|test$)/i.test(s)) return true;
  if (/^测试/.test(s)) return true;                 // 短句且以"测试"开头
  if (/^(系统自检|健康检查测试|直接插入测试|记忆测试)/.test(s)) return true;
  if (/^无法提炼|^无法从该对话片段中提炼/.test(s)) return true;
  return false;
}

(async () => {
  const db = await lancedb.connect(DB);
  const summary = [];
  const allHits = [];

  for (const name of TABLES) {
    const t = await db.openTable(name);
    const rows = await t.query().where('true').toArray();
    const hits = rows.filter(r => isTestJunk(r.content));
    summary.push({ name, total: rows.length, junk: hits.length });
    hits.forEach(r => allHits.push({ table: name, row: r }));
  }

  summary.forEach(s => console.log(`${s.name.padEnd(18)} 总数 ${String(s.total).padStart(6)} | 判定测试数据 ${s.junk}`));
  console.log(`\n合计待删 ${allHits.length} 条\n`);

  // 按表分组打印
  for (const name of TABLES) {
    const list = allHits.filter(h => h.table === name);
    if (!list.length) continue;
    console.log(`--- ${name} (${list.length}) ---`);
    list.forEach(({ row }, i) => {
      if (i < 12) console.log(`  [${row.score}分] ${JSON.stringify(String(row.content).substring(0, 62))}`);
    });
    if (list.length > 12) console.log(`  ... 还有 ${list.length - 12} 条`);
  }

  if (!APPLY) { console.log('\n[只报告] 加 --apply 才删'); return; }

  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const backupPath = path.join(__dirname, '..', 'data', `test_data_final_backup_${stamp}.json`);
  fs.writeFileSync(backupPath, JSON.stringify(
    allHits.map(({ table, row }) => ({
      table, id: row.id, content: String(row.content), score: row.score,
    })), null, 2), 'utf-8');
  console.log(`\n已备份到 ${backupPath}`);

  for (const name of TABLES) {
    const list = allHits.filter(h => h.table === name);
    if (!list.length) continue;
    const t = await db.openTable(name);
    const before = await t.countRows();
    let ok = 0;
    for (const { row } of list) {
      try { await t.delete(`id = '${String(row.id).replace(/'/g, "''")}'`); ok++; }
      catch (e) { console.warn(`  失败 ${row.id}: ${e.message}`); }
    }
    console.log(`${name}: 删 ${ok} 条，${before} → ${await t.countRows()}`);
  }
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
