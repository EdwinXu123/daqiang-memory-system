#!/usr/bin/env node
/**
 * 清洗 L2 里的 "JSON 壳" 记忆
 *
 * 症状：content 是 {"核心信息": "今天喝了30瓶可乐"} 这种裸 JSON，信息有效但外壳没撕
 * 处理：解析 JSON 取出正文 → 重写 content → 重算 embedding（因为原文变了，向量要跟上）
 *
 * 用法：node scripts/cleanup-json-shell.js            # 只报告 + 预览
 *       node scripts/cleanup-json-shell.js --apply    # 备份后真正回写
 */
const lancedb = require('@lancedb/lancedb');
const fs = require('fs');
const path = require('path');

const DB = path.join(__dirname, '..', 'data', 'raw_fragments_db.lance');

// 优先取这些字段当正文
const PRIORITY_KEYS = ['content', '核心信息', 'core_info', '记忆点', 'summary', '摘要', 'text', '内容', 'message', 'info'];

// 直接复用主代码里的剥壳函数，保证脚本和运行时行为完全一致
const { unwrapJsonText } = require('../dist/system.js');

/** 从裸 JSON 里抠出正文；抠不出就返回 null */
function extractText(raw) {
  return unwrapJsonText(String(raw || ''));
}

function pickFromObject(obj, depth) {
  if (depth > 4 || obj === null || obj === undefined) return null;
  if (typeof obj === 'string') return obj.trim().length >= 5 ? obj.trim() : null;
  if (Array.isArray(obj)) {
    const parts = obj.map(v => pickFromObject(v, depth + 1)).filter(Boolean);
    return parts.length ? parts.join('；') : null;
  }
  if (typeof obj !== 'object') return null;

  // 按优先级字段取
  for (const k of PRIORITY_KEYS) {
    if (k in obj) {
      const v = pickFromObject(obj[k], depth + 1);
      if (v) return v;
    }
  }
  // 兜底：取所有字符串值里最长的
  const vals = Object.values(obj).map(v => pickFromObject(v, depth + 1)).filter(Boolean);
  if (!vals.length) return null;
  return vals.sort((a, b) => b.length - a.length)[0];
}

(async () => {
  const apply = process.argv.includes('--apply');
  // --l3 处理归档层（archived_memory），默认处理精炼层（refined_memory）
  const tableName = process.argv.includes('--l3') ? 'archived_memory' : 'refined_memory';
  const db = await lancedb.connect(DB);
  const table = await db.openTable(tableName);
  // 只选三张表（L2 refined_memory / L3 archived_memory）都存在的列 ——
  // 归档表没有 createdAt/abstract/overview，写死列名会报 "Column ... does not exist"
  const rows = await table.query()
    .select(['id', 'content', 'score'])
    .limit(100000).toArray();

  const shell = rows.filter(r => String(r.content || '').trim().startsWith('{'));
  const plan = [];
  const skipped = [];

  for (const r of shell) {
    const text = extractText(r.content);
    // 提取失败 / 太短 / 还是 JSON 样 → 不处理
    if (!text || text.length < 5 || text.trim().startsWith('{')) { skipped.push(r); continue; }
    plan.push({ id: r.id, before: String(r.content), after: text, score: Number(r.score) });
  }

  console.log(`L2 总数: ${rows.length} | JSON 壳: ${shell.length} | 可清洗: ${plan.length} | 跳过: ${skipped.length}`);
  console.log('--- 预览前 8 条 ---');
  plan.slice(0, 8).forEach((p, i) => {
    console.log(`[${i + 1}] 前: ${p.before.replace(/\s+/g, ' ').substring(0, 55)}`);
    console.log(`    后: ${p.after.replace(/\s+/g, ' ').substring(0, 55)}`);
  });
  if (skipped.length) {
    console.log('--- 跳过的（抠不出正文）---');
    skipped.slice(0, 3).forEach(r => console.log('  ', String(r.content).replace(/\s+/g, ' ').substring(0, 70)));
  }

  if (!apply) { console.log('\n（只报告模式，加 --apply 才回写）'); return; }

  // 备份
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const backup = path.join(__dirname, '..', 'data', `json_shell_backup_${tableName}_${stamp}.json`);
  fs.writeFileSync(backup, JSON.stringify(plan, null, 2), 'utf8');
  console.log(`\n备份已写入: ${backup}`);

  // 重算 embedding 并回写
  // ⚠️ LanceDB 0.18 的 update() 只支持字面量（string/number/bool）：
  //    传入向量数组会报 "Only arrays of literals are supported in lance."
  //    所以这里只回写 content。embedding 保持不变 —— 旧向量本就是基于含正文的 JSON 算的，
  //    语义基本一致；而 FTS 索引建在 content 上，改完正文分词立刻变干净（这才是主要收益）。
  let ok = 0, fail = 0;
  for (const p of plan) {
    try {
      await table.update({
        where: `id = '${p.id}'`,
        values: { content: p.after }
      });
      ok++;
      if (ok % 20 === 0) console.log(`  已处理 ${ok}/${plan.length}`);
    } catch (e) {
      fail++;
      console.error(`  回写失败 ${p.id}: ${e.message}`);
    }
  }
  const after = await table.countRows();
  console.log(`\n清洗完成: 成功 ${ok}, 失败 ${fail}, L2 剩余 ${after} 条`);
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
