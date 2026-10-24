#!/usr/bin/env node
/** 验证 pruner.selectDemotions 的筛选/排序逻辑（不碰数据库） */
const { SynapsePruner } = require('../dist/dreaming/pruner.js');

const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();

function mem(id, score, ageDays, extra = {}) {
  return {
    id, content: `mem-${id}`, embedding: [], score,
    tags: [], createdAt: now - ageDays * DAY, updatedAt: now - ageDays * DAY,
    sourceFragments: [], ...extra
  };
}

const pruner = new SynapsePruner({ maxMemoryLines: 200 });
const opts = { maxCount: 10, batchLimit: 5, minAgeDays: 30, maxScore: 5 };

// 构造 14 条：超过上限 10 → 溢出 4，但 batchLimit 5，所以最多拿 4 条
const existing = [
  mem('new-high', 9, 5),        // 新 + 高分 → 不动
  mem('new-low', 4, 5),         // 新（<30天）→ 不动
  mem('old-high', 8, 100),      // 高分 → 不动
  mem('recalled', 4, 100),      // 老 + 低分，但 10 天前被搜到 → 保留
  mem('d1', 3, 200),            // 老 + 低分 + 从未召回 → 该降
  mem('d2', 5, 300),            // 老 + 低分 → 该降
  mem('d3', 2, 150),            // 最低分 → 最先降
  mem('d4', 4, 400),            // 老 + 低分 → 该降
  mem('keep1', 7, 80),
  mem('keep2', 6, 90),
  mem('keep3', 9, 60),
  mem('keep4', 6, 70),
  mem('keep5', 7, 50),
  mem('keep6', 8, 40),
];

const stats = new Map([
  ['recalled', { recallCount: 3, lastRecalledAt: now - 10 * DAY }],
  ['d1', { recallCount: 0, lastRecalledAt: null }],
]);

const out = pruner.selectDemotions(existing, stats, opts);
console.log('总数 14 / 上限 10 → 溢出 4，batchLimit 5');
console.log('选中降级:', out.map(m => `${m.id}(score=${m.score})`).join(', ') || '(无)');

const ids = out.map(m => m.id);
const checks = [
  ['不该动新的', !ids.includes('new-high') && !ids.includes('new-low')],
  ['不该动高分的', !ids.includes('old-high')],
  ['不该动近期被搜到的', !ids.includes('recalled')],
  ['最低分 d3 必须入选', ids.includes('d3')],
  ['数量不超过溢出量', out.length <= 4],
];
let bad = 0;
for (const [name, ok] of checks) { console.log(` ${ok ? '✓' : '✗'} ${name}`); if (!ok) bad++; }

// 未超上限 → 不降级
const noOverflow = pruner.selectDemotions(existing.slice(0, 8), stats, opts);
console.log(` ${noOverflow.length === 0 ? '✓' : '✗'} 未超上限时不降级`);
if (noOverflow.length !== 0) bad++;

console.log(bad === 0 ? '\n全部通过' : `\n${bad} 项失败`);
process.exitCode = bad === 0 ? 0 : 1;
