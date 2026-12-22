#!/usr/bin/env node
/**
 * 诊断「记忆里为什么查不到某个关键词」
 *
 * 用法:
 *   node scripts/diagnose_missing_memory.mjs "笑话"
 *   node scripts/diagnose_missing_memory.mjs "飞书" --repo ~/Project/memory-system
 *
 * 它按 L4 → L2/L3 → 做梦压缩比 的顺序取证，最后给出结论：
 * 内容落在哪一层、被哪条通道吃掉的（摘要过滤 / 路B搬半句 / dedup）。
 *
 * 依赖: 只读。不改任何数据。repo 里需有 node_modules/@lancedb/lancedb。
 */

import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const args = process.argv.slice(2);
const keyword = args.find(a => !a.startsWith('--'));
const repoFlag = args.indexOf('--repo');
const REPO = repoFlag >= 0
  ? args[repoFlag + 1].replace(/^~/, os.homedir())
  : path.join(os.homedir(), 'Project', 'memory-system');

if (!keyword) {
  console.error('用法: node scripts/diagnose_missing_memory.mjs "<关键词>" [--repo <路径>]');
  process.exit(1);
}

const DB_PATH = path.join(REPO, 'data', 'raw_fragments_db.lance');
if (!fs.existsSync(DB_PATH)) {
  console.error(`✗ 找不到库: ${DB_PATH}`);
  console.error('  data/ 下的 *.lance 是废弃空壳，库根目录是 data/raw_fragments_db.lance');
  process.exit(1);
}

const lancedb = await import(path.join(REPO, 'node_modules', '@lancedb', 'lancedb', 'dist', 'index.js'));
const db = await lancedb.connect(DB_PATH);

const norm = v => { const n = Number(v); return Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : 0; };
const toArr = v => typeof v?.toArray === 'function' ? v.toArray() : (Array.isArray(v) ? v : []);
const local = ts => new Date(norm(ts)).toLocaleString('zh-CN', { hour12: false });
const utc = ts => new Date(norm(ts)).toISOString().replace('T', ' ').slice(0, 19);

// LIKE 里单引号要转义
const esc = s => s.replace(/'/g, "''");

console.log(`\n关键词: 「${keyword}」`);
console.log(`库: ${DB_PATH}`);
console.log('='.repeat(70));

// ---------- 1. L4 原始碎片 ----------
let frags = [];
try {
  const t = await db.openTable('raw_fragments');
  frags = await t.query().where(`content LIKE '%${esc(keyword)}%'`).limit(200).toArray();
} catch (e) {
  console.error('读 raw_fragments 失败:', e.message);
}

console.log(`\n【第1层】L4 原始碎片: ${frags.length} 条命中`);
const fragById = new Map();
for (const f of frags) {
  fragById.set(String(f.id), f);
}
frags
  .sort((a, b) => norm(a.timestamp) - norm(b.timestamp))
  .slice(0, 30)
  .forEach(f => {
    console.log(`  ${local(f.timestamp)}  [${f.from}]  dreamed=${f.is_dreamed} failed=${f.is_failed}`);
    console.log(`     id=${String(f.id).slice(0, 18)}  ${String(f.content).slice(0, 110).replace(/\n/g, ' / ')}`);
  });
if (frags.length > 30) console.log(`  … 还有 ${frags.length - 30} 条`);

// ---------- 2. L2 / L3 ----------
const hits2 = [];
for (const name of ['refined_memory', 'archived_memory']) {
  let rows = [];
  try {
    const t = await db.openTable(name);
    rows = await t.query().where(`content LIKE '%${esc(keyword)}%'`).limit(200).toArray();
  } catch (e) {
    console.log(`\n  读 ${name} 失败: ${e.message}`);
    continue;
  }
  console.log(`\n【第2层】${name}: ${rows.length} 条命中`);
  for (const r of rows.sort((a, b) => norm(a.createdAt) - norm(b.createdAt))) {
    const sf = toArr(r.sourceFragments).map(String);
    const fromUser = sf.some(id => fragById.get(id)?.from === 'user');
    const fromAsst = sf.some(id => fragById.get(id)?.from === 'assistant');
    console.log(`  ${local(r.createdAt)}  score=${r.score}`);
    console.log(`     ${String(r.content).slice(0, 150).replace(/\n/g, ' / ')}`);
    console.log(`     sourceFragments: ${sf.length} 个${fromUser ? ' [含USER碎片]' : ''}${fromAsst ? ' [含ASSISTANT碎片]' : ''}`);
    hits2.push({ layer: name, fromUser, fromAsst, content: String(r.content) });
  }
}

// ---------- 3. 做梦压缩比 ----------
console.log(`\n【第3层】最近 3 天做梦压缩比`);
const dataDir = path.join(REPO, 'data');
let csvFiles = [];
try {
  csvFiles = fs.readdirSync(dataDir)
    .filter(f => /^dream_events_\d{8}\.csv$/.test(f))
    .sort()
    .slice(-3);
} catch { /* ignore */ }

for (const f of csvFiles) {
  const raw = fs.readFileSync(path.join(dataDir, f), 'utf8');
  const steps = [...raw.matchAll(/consolidate_([a-z]+)[^\n]*?input=(\d+) → output=(\d+)/g)]
    .map(m => `${m[1]} ${m[2]}→${m[3]}`);
  const starts = (raw.match(/process_start/g) || []).length;
  console.log(`  ${f}  批次=${starts}  ${steps.length ? steps.join(', ') : '无 consolidate 记录'}`);
}

// ---------- 4. 结论 ----------
console.log('\n' + '='.repeat(70));
console.log('【结论】');

if (frags.length === 0) {
  console.log('  ✗ L4 里也没有原文 → 不是记忆丢失，是内容压根没进库。');
  console.log('    查 hook 是否在跑: ps aux | grep handler.js');
  console.log('    查 last_processed_timestamp.json: ~/.openclaw/workspace/hooks/save-fragment/');
} else if (hits2.length === 0) {
  console.log('  ✗ L4 有原文，L2/L3 完全没有 → 被摘要环节过滤掉了。');
  console.log('    这是设计行为: prompts.ts summarize「过滤无实质信息的废话」。');
  console.log('    技术讨论会留，闲聊/笑话/寒暄会被判为废话。要改是产品取舍，先问大哥。');
} else {
  const shellOnly = hits2.every(h => /^用户(请求|询问|问|想)/.test(h.content.trim()) && h.content.length < 30);
  const onlyUser = hits2.every(h => h.fromUser && !h.fromAsst);
  if (shellOnly) {
    console.log('  ✗ L2 里只有空壳（「用户请求 X」）→ 路B搬半句（通道②）。');
    console.log(`    位置: src/system.ts:512 promoteFragmentFromLayer4`);
    console.log('    机制: 检索只命中 USER 那半句 → 单独摘要 → 必然产出空壳 + markDreamed 抢断 DreamLoop。');
  } else if (onlyUser) {
    console.log('  ⚠ L2 命中的记忆只引用了 USER 碎片，没有 ASSISTANT 的 → 回答内容没进 L2。');
  } else {
    console.log('  ✓ L2/L3 里有实质内容，关键词命中正常。');
    console.log('    若检索仍搜不出来，问题在召回而非存储 → 试 FORCE_REBUILD_VECTOR=1 重建索引。');
  }
}
console.log('');
console.log('提醒: 碎片 timestamp 是 UTC，dream_events CSV 是本地时间，差 8 小时。');
console.log('      比对时间务必先对齐，否则会把「就在这批里」误判成「批次不含目标」。');

try { await db.close?.(); } catch { /* ignore */ }
