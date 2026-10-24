#!/usr/bin/env node
/**
 * 清理 L2 垃圾记忆（模型提炼失败的产物）
 * 用法：node _cleanup_junk.js            # 只报告
 *       node _cleanup_junk.js --delete   # 备份后删除
 */
const lancedb = require('@lancedb/lancedb');
const fs = require('fs');
const path = require('path');

// 只匹配"模型元回复"特征：无法提炼 / 占位符 / test1 / 英文 No information 等
// 注意不要用「未包含」「没有提供」这类泛词——会误伤真实的技术结论记忆
const BAD = /无法提炼|未能提炼|占位符|无法提取有效|['"]?test1['"]?|健康检查测试|memory_system_fix_tested|No information to extract|No specific information|No meaningful content/i;
const DB = path.join(__dirname, '..', 'data', 'raw_fragments_db.lance');

(async () => {
  const db = await lancedb.connect(DB);
  const table = await db.openTable('refined_memory');
  const rows = await table.query()
    .select(['id', 'content', 'score', 'createdAt', 'updatedAt', 'tags', 'type', 'abstract', 'overview'])
    .limit(100000).toArray();

  const junk = rows.filter(r => BAD.test(String(r.content || '')));
  console.log(`L2 总数: ${rows.length} / 命中垃圾: ${junk.length}`);

  if (junk.length === 0) return;

  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const backup = path.join(__dirname, '..', 'data', `refined_junk_backup_${stamp}.json`);
  fs.writeFileSync(backup, JSON.stringify(junk.map(r => ({
    id: r.id, content: r.content, score: Number(r.score),
    createdAt: Number(r.createdAt), updatedAt: Number(r.updatedAt),
    tags: r.tags ? Array.from(r.tags) : [], type: r.type, abstract: r.abstract, overview: r.overview
  })), null, 2), 'utf8');
  console.log(`备份已写入: ${backup}`);

  if (!process.argv.includes('--delete')) {
    console.log('（只报告模式，加 --delete 才真删）');
    return;
  }

  const pred = junk.map(r => `id = '${r.id}'`).join(' OR ');
  const deleted = await table.delete(pred);
  const after = await table.countRows();
  console.log(`已删除 ${deleted} 条，剩余 ${after} 条`);
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
