#!/usr/bin/env node
/** 删除 L2 里无信息量的 JSON 壳 + 模型拒绝回复（保留含真实内容的壳） */
const lancedb = require('@lancedb/lancedb');
const fs = require('fs');
const path = require('path');
const DB = '/Users/edwin/Project/memory-system/data/raw_fragments_db.lance';
const APPLY = process.argv.includes('--apply');

// 明确的垃圾：纯测试 / 无信息量 / 模型拒绝回复
const JUNK = [
  /^\{.*测试存储功能.*true.*\}$/,
  /^\{.*test_fix_save_capability.*\}$/,
  /^\[.*今天测试记忆系统修复结果.*\]$/,
  /提炼结果.*未知/,
  /^\{\s*"content":\s*"彻底搜索"\s*\}/,
  /^\{\s*"content":\s*"什么情况"\s*\}/,
  /^\{\s*"keyword":\s*"什么情况"\s*\}/,
  /^\{\s*"LanceDB",\s*"schema",\s*"error",\s*"fix"\s*\}$/,
  /^无法从该对话片段中提炼/,
];

// 明确要保留（含真实信息）
const KEEP = /user_topic|承认大强|承认大强的表格|2026\/5\/8.*Playwright/;

(async () => {
  const db = await lancedb.connect(DB);
  const t = await db.openTable('refined_memory');
  const rows = await t.query().where('true').toArray();
  const before = await t.countRows();

  const hits = rows.filter(r => {
    const c = String(r.content || '').trim();
    if (KEEP.test(c)) return false;
    return JUNK.some(re => re.test(c));
  });

  console.log(`命中 ${hits.length} 条待删：`);
  hits.forEach(r => console.log(`  [${r.score}分] ${JSON.stringify(String(r.content).substring(0, 70))}`));

  if (!APPLY) { console.log('\n[只报告] 加 --apply 才删'); return; }

  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const backupPath = path.join(__dirname, '..', 'data', `l2_junk_extra_backup_${stamp}.json`);
  fs.writeFileSync(backupPath, JSON.stringify(hits.map(r => ({ id: r.id, content: String(r.content), score: r.score })), null, 2), 'utf-8');
  console.log(`\n已备份到 ${backupPath}`);

  let ok = 0;
  for (const r of hits) {
    try { await t.delete(`id = '${String(r.id).replace(/'/g, "''")}'`); ok++; }
    catch (e) { console.warn(`失败 ${r.id}: ${e.message}`); }
  }
  console.log(`已删 ${ok} 条：L2 ${before} → ${await t.countRows()}`);
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
