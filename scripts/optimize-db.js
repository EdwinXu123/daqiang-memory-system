#!/usr/bin/env node
/**
 * LanceDB 空间回收：compact 小文件 + 清理历史版本
 * 用法: node scripts/optimize-db.js [表名...] [--apply]
 *   默认只预览（统计行数/文件数/占用），不动数据；
 *   加 --apply 才真正执行，且 cleanupOlderThan = new Date() 会删除除当前版本外的所有历史版本（不可逆）。
 */
const lancedb = require('@lancedb/lancedb');
const fs = require('fs');
const path = require('path');

const DB = '/Users/edwin/Project/memory-system/data/raw_fragments_db.lance';
const ALL = ['raw_fragments', 'refined_memory', 'archived_memory', 'fragment_signals',
  'session_summaries', 'profiles', 'events', 'resources', 'skills'];

function dirStats(dir) {
  let files = 0, bytes = 0;
  const walk = (d) => {
    let items;
    try { items = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      const p = path.join(d, it.name);
      if (it.isDirectory()) walk(p);
      else { try { files++; bytes += fs.statSync(p).size; } catch {} }
    }
  };
  walk(dir);
  return { files, mb: (bytes / 1024 / 1024).toFixed(1) };
}

(async () => {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const tableArgs = args.filter(a => !a.startsWith('--'));
  const targets = tableArgs.length ? tableArgs : ALL;
  const db = await lancedb.connect(DB);
  let totalSavedMb = 0;

  if (!apply) {
    console.log('预览模式（默认）：只看不删。确认后加 --apply 才执行 compact + 清理历史版本。\n');
  }

  for (const name of targets) {
    const dir = path.join(DB, `${name}.lance`);
    let table;
    try { table = await db.openTable(name); }
    catch (e) { console.log(`${name}: 打不开 - ${e.message}`); continue; }

    const rowsBefore = await table.countRows();
    const before = dirStats(dir);

    if (!apply) {
      console.log(`${name}: 行数 ${rowsBefore} | 文件 ${before.files} | 空间 ${before.mb}M（未执行）`);
      continue;
    }

    const t0 = Date.now();

    let stats;
    try {
      stats = await table.optimize({ cleanupOlderThan: new Date(), deleteUnverified: true });
    } catch (e) {
      console.log(`${name}: optimize 失败 - ${e.message}`);
      continue;
    }

    const ms = Date.now() - t0;
    const rowsAfter = await table.countRows();
    const after = dirStats(dir);
    const saved = (parseFloat(before.mb) - parseFloat(after.mb)).toFixed(1);
    totalSavedMb += parseFloat(saved);

    const ok = rowsBefore === rowsAfter ? '✓' : '✗ 行数变了!';
    console.log(
      `${name}: 行数 ${rowsBefore}→${rowsAfter} ${ok} | 文件 ${before.files}→${after.files} | ` +
      `空间 ${before.mb}M→${after.mb}M (回收 ${saved}M) | ${ms}ms`
    );
  }

  if (apply) console.log(`\n合计回收 ${totalSavedMb.toFixed(1)} MB`);
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
