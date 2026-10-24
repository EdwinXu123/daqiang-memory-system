#!/usr/bin/env node
/** 检测零向量污染：embedding 全 0 的记录在向量检索里永远搜不到 */
const path = require('path');
const lancedb = require('@lancedb/lancedb');

// 注意：dbPath 是整个库的根目录（历史命名，实际装所有表），不是只有碎片表
const DATA = '/Users/edwin/Project/memory-system/data/raw_fragments_db.lance';

async function main() {
  const db = await lancedb.connect(DATA);

  for (const name of ['refined_memory', 'raw_fragments', 'archived_memory']) {
    let table;
    try { table = await db.openTable(name); } catch (e) { console.log(`${name}: 打不开`); continue; }
    const rows = await table.query().where('true').toArray();
    let zero = 0;
    const samples = [];
    for (const r of rows) {
      const e = r.embedding;
      let arr = null;
      if (typeof e?.toArray === 'function') arr = e.toArray();
      else if (Array.isArray(e)) arr = e;
      if (!arr || arr.length === 0) { zero++; continue; }
      let allZero = true;
      for (let i = 0; i < arr.length; i++) { if (Number(arr[i]) !== 0) { allZero = false; break; } }
      if (allZero) {
        zero++;
        if (samples.length < 3) samples.push(`[${r.id}] ${String(r.content || '').substring(0, 50)}`);
      }
    }
    const pct = rows.length ? ((zero / rows.length) * 100).toFixed(2) : '0';
    console.log(`${name}: 共 ${rows.length} 条，零向量 ${zero} 条 (${pct}%)`);
    samples.forEach(s => console.log(`    例: ${s}`));
  }
}

main().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
