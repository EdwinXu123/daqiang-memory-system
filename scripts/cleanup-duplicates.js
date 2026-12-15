#!/usr/bin/env node
/**
 * 清理 L2 里的重复记忆
 * 用法: node scripts/cleanup-duplicates.js          只报告
 *       node scripts/cleanup-duplicates.js --apply  真的删（先备份）
 *
 * 保留策略：内容最长 → 同长度取分数高 → 同分取更早创建
 * （内容是另一条的子串时，保留更全的那条，避免丢信息）
 */
const lancedb = require('@lancedb/lancedb');
const fs = require('fs');
const path = require('path');
const { normalizeForCompare } = require('../dist/utils/content-normalize.js');

const DB = '/Users/edwin/Project/memory-system/data/raw_fragments_db.lance';
const APPLY = process.argv.includes('--apply');

/** 两条已归一化内容是否重复（避免重复归一化开销） */
function dupNorm(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  return s.length >= 15 && l.includes(s);
}

/** 脏数据特征打分：越高越该删（"测试记忆：xxx" 这种不如 "xxx" 干净） */
function dirtScore(content) {
  const s = String(content || '');
  let d = 0;
  if (/测试|test|debug|占位|TODO|自检/i.test(s)) d += 1000;
  if (/^[\[{"']/.test(s.trim())) d += 500;          // JSON 括号开头
  if (/^(user|assistant|system)\s*[:：]/i.test(s.trim())) d += 300;
  return d;
}

function pickKeep(group) {
  return group.slice().sort((a, b) => {
    const la = String(a.content || '').length;
    const lb = String(b.content || '').length;
    // 1. 长度差超过 20% → 长的信息更全，优先保留（信息完整 > 内容干净）
    if (Math.abs(la - lb) / Math.max(la, lb) > 0.2) return lb - la;
    // 2. 长度接近 → 挑干净的（"测试记忆：xxx" 让位给 "xxx"）
    const d = dirtScore(a.content) - dirtScore(b.content);
    if (d !== 0) return d;
    // 3. 脏度相同 → 长的优先
    if (lb !== la) return lb - la;
    // 4. 同长度取分数高，再取更早创建
    const s = (Number(b.score) || 0) - (Number(a.score) || 0);
    if (s !== 0) return s;
    return (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
  })[0];
}

(async () => {
  const db = await lancedb.connect(DB);
  const table = await db.openTable('refined_memory');
  const rows = await table.query().where('true').toArray();
  console.log(`L2 总条数: ${rows.length}`);

  // 先按归一化精确分组
  const exact = new Map();
  for (const r of rows) {
    const k = normalizeForCompare(r.content);
    if (!exact.has(k)) exact.set(k, []);
    exact.get(k).push(r);
  }

  // 再把互为子串的组并起来
  const keys = [...exact.keys()];
  const groups = [];
  const usedKey = new Set();
  for (let i = 0; i < keys.length; i++) {
    if (usedKey.has(i)) continue;
    let group = [...exact.get(keys[i])];
    usedKey.add(i);
    for (let j = i + 1; j < keys.length; j++) {
      if (usedKey.has(j)) continue;
      if (dupNorm(keys[i], keys[j])) {
        group = group.concat(exact.get(keys[j]));
        usedKey.add(j);
      }
    }
    groups.push(group);
  }

  const dupGroups = groups.filter(g => g.length > 1);
  const toDelete = [];
  const report = [];
  let unsafe = 0;
  for (const g of dupGroups) {
    const keep = pickKeep(g);
    const kn = normalizeForCompare(keep.content);
    const dels = [];
    for (const r of g) {
      if (r.id === keep.id) continue;
      const rn = normalizeForCompare(r.content);
      // 只删与保留项「直接重复」的条目。
      // 聚类可能通过中间项把不相干的条目串进来（A~C、C~B 但 A 和 B 无关），
      // 这种情况宁可少删也不误删。
      if (!(kn === rn || kn.includes(rn) || rn.includes(kn))) {
        console.log(`  [跳过-非直接重复] ${String(r.content).substring(0, 50)}`);
        continue;
      }
      dels.push(r);
    }
    toDelete.push(...dels);
    if (dels.length > 0) {
      report.push({
        keep: { id: keep.id, content: String(keep.content).substring(0, 60), score: keep.score, len: String(keep.content).length },
        delete: dels.map(r => ({ id: r.id, content: String(r.content).substring(0, 60), score: r.score, len: String(r.content).length })),
      });
    }
  }

  console.log(`重复组: ${dupGroups.length} 组，待删: ${toDelete.length} 条`);
  console.log(`安全策略: 只删与保留项直接重复（含互为子串）的条目，聚类串进来的不相干条目不删\n`);
  report.slice(0, 12).forEach(g => {
    console.log(`保留 [${g.keep.score}分/${g.keep.len}字] ${g.keep.content}`);
    g.delete.forEach(d => console.log(`   删 [${d.score}分/${d.len}字] ${d.content}`));
  });
  if (report.length > 12) console.log(`\n... 还有 ${report.length - 12} 组未显示`);

  if (toDelete.length === 0) {
    console.log('\n没有重复，无需清理');
    return;
  }

  if (!APPLY) {
    console.log('\n[只报告] 加 --apply 才会真删');
    return;
  }

  // 备份
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const backupPath = path.join(__dirname, '..', 'data', `duplicates_backup_${stamp}.json`);
  // 备份必须存「完整行」：只存前 60 字 + 分数是恢复不回来的。
  // embedding 是 Float32Array，JSON 里会变成 {"0":..} 的对象，这里转成普通数组。
  const backupRows = toDelete.map(r => ({
    ...r,
    embedding: Array.from(r.embedding ?? []),
  }));
  fs.writeFileSync(backupPath, JSON.stringify({ createdAt: Date.now(), groups: report, rows: backupRows }, null, 2), 'utf-8');
  console.log(`\n已备份到 ${backupPath}`);

  let deleted = 0, failed = 0;
  for (const r of toDelete) {
    try {
      const safeId = String(r.id).replace(/'/g, "''");
      await table.delete(`id = '${safeId}'`);
      deleted++;
    } catch (e) {
      failed++;
      console.warn(`删除失败 ${r.id}: ${e.message}`);
    }
  }

  const after = await table.countRows();
  console.log(`\n已删除 ${deleted} 条${failed ? `，失败 ${failed} 条` : ''}，L2 剩余 ${after} 条`);
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
