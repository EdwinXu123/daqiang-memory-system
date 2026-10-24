#!/usr/bin/env node
/**
 * 清理 L4 测试碎片（源头，不删会反复被检索到并晋级成 L2 垃圾记忆）
 * 只按精确 ID 删除，不做模式匹配 —— 避免误伤含 test 字样的正常对话
 *
 * 用法：node scripts/cleanup-test-fragments.js           # 只报告
 *       node scripts/cleanup-test-fragments.js --delete  # 备份后删除
 */
const lancedb = require('@lancedb/lancedb');
const fs = require('fs');
const path = require('path');

// 精确白名单：纯测试字符串，零信息价值
const TEST_IDS = [
  'test1-17',                    // content = "test1"
  '7a972931',                    // content = "健康检查测试-<时间戳>"（前缀匹配，见下）
];

const DB = path.join(__dirname, '..', 'data', 'raw_fragments_db.lance');

(async () => {
  const db = await lancedb.connect(DB);
  const table = await db.openTable('raw_fragments');
  const rows = await table.query()
    .select(['id', 'content', 'agent', 'sessionId', 'from', 'timestamp', 'tags', 'is_dreamed', 'is_expired', 'embedding'])
    .limit(300000).toArray();

  // 精确判定：id 以 test1 开头（人为测试 ID），或以 7a972931 开头的 UUID
  const targets = rows.filter(r => {
    const id = String(r.id);
    return id.startsWith('test1') || id.startsWith('7a972931');
  });

  console.log(`L4 总数: ${rows.length} / 命中测试碎片: ${targets.length}`);
  if (targets.length === 0) return;

  targets.forEach(r => console.log(`  id=${r.id} agent=${r.agent} | ${String(r.content).replace(/\s+/g, ' ').substring(0, 60)}`));

  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const backup = path.join(__dirname, '..', 'data', `raw_test_fragments_backup_${stamp}.json`);
  fs.writeFileSync(backup, JSON.stringify(targets.map(r => ({
    id: r.id, content: r.content, agent: r.agent, sessionId: r.sessionId, from: r.from,
    timestamp: Number(r.timestamp), tags: r.tags ? Array.from(r.tags) : [],
    is_dreamed: r.is_dreamed, is_expired: r.is_expired,
    embedding: String(r.embedding).substring(0, 40) + '...(truncated, 1024d)'
  })), null, 2), 'utf8');
  console.log(`备份已写入: ${backup}`);

  if (!process.argv.includes('--delete')) {
    console.log('（只报告模式，加 --delete 才真删）');
    return;
  }

  const pred = targets.map(r => `id = '${r.id}'`).join(' OR ');
  await table.delete(pred);
  const after = await table.countRows();
  console.log(`删除完成，L4 剩余 ${after} 条（原 ${rows.length}）`);
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
