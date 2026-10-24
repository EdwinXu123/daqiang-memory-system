#!/usr/bin/env node
/** 检查 L2 里的重复/近似重复记忆（反映 consolidate 的合并效果） */
const lancedb = require('@lancedb/lancedb');
const DB = '/Users/edwin/Project/memory-system/data/raw_fragments_db.lance';

function norm(s) {
  return String(s || '').toLowerCase().replace(/[\s\u3000，。！？、；：""''（）()[\]{}*#`\-_>|~]/g, '');
}

(async () => {
  const db = await lancedb.connect(DB);
  const t = await db.openTable('refined_memory');
  const rows = await t.query().where('true').toArray();
  console.log(`L2 总条数: ${rows.length}\n`);

  // 1. 完全相同
  const exact = new Map();
  for (const r of rows) {
    const k = String(r.content || '').trim();
    if (!exact.has(k)) exact.set(k, []);
    exact.get(k).push(r);
  }
  const exactDup = [...exact.entries()].filter(([, v]) => v.length > 1);
  const exactExtra = exactDup.reduce((s, [, v]) => s + v.length - 1, 0);
  console.log(`完全相同: ${exactDup.length} 组，多出 ${exactExtra} 条`);
  exactDup.slice(0, 3).forEach(([k, v]) => {
    console.log(`  x${v.length} | score=${v.map(x => x.score).join(',')} | ${k.substring(0, 45)}`);
  });

  // 2. 前 40 字相同（近似重复）
  const prefix = new Map();
  for (const r of rows) {
    const k = norm(r.content).substring(0, 40);
    if (k.length < 15) continue;
    if (!prefix.has(k)) prefix.set(k, []);
    prefix.get(k).push(r);
  }
  const nearDup = [...prefix.entries()].filter(([, v]) => v.length > 1);
  const nearExtra = nearDup.reduce((s, [, v]) => s + v.length - 1, 0);
  console.log(`\n前40字相同: ${nearDup.length} 组，多出 ${nearExtra} 条`);
  nearDup.slice(0, 5).forEach(([k, v]) => {
    console.log(`  x${v.length} | ${k.substring(0, 45)}...`);
  });

  // 3. 分数分布
  const scores = rows.map(r => Number(r.score) || 0);
  const buckets = {};
  for (const s of scores) { const b = Math.floor(s); buckets[b] = (buckets[b] || 0) + 1; }
  console.log('\n分数分布:', Object.entries(buckets).sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}分:${v}`).join('  '));

  // 4. 短内容（可能是碎片残留）
  const short = rows.filter(r => String(r.content || '').trim().length < 20);
  console.log(`\n内容短于 20 字: ${short.length} 条`);
  short.slice(0, 5).forEach(r => console.log(`  [${r.score}分] ${String(r.content).substring(0, 40)}`));
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
