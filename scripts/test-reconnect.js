#!/usr/bin/env node
/** 验证 close() 之后能自动重连（复现 hook 的误用场景） */
const { createLanceDBClient } = require('../dist/data/lancedb.js');
const DB = '/Users/edwin/Project/memory-system/data/raw_fragments_db.lance';

(async () => {
  const db = await createLanceDBClient(DB);

  const before = await (await db.getSessionSummariesTable()).countRows();
  console.log(`1. 初始访问成功，session_summaries = ${before} 行`);

  await db.close();
  console.log('2. 已调用 close()（模拟 hook 的误用）');

  try {
    const t = await db.getSessionSummariesTable();
    const after = await t.countRows();
    console.log(`3. close 后再访问：成功（自动重连），session_summaries = ${after} 行`);
    console.log(after === before ? '\n通过：重连后数据一致' : `\n注意：行数变了 ${before} → ${after}`);
  } catch (e) {
    console.log(`3. close 后再访问：仍然失败 - ${e.message}`);
    process.exitCode = 1;
  }

  // 再验证其他表也走同一路径
  try {
    const m = await db.getMemoryTable();
    console.log(`4. 记忆表也能访问：${await m.countRows()} 行`);
  } catch (e) {
    console.log(`4. 记忆表访问失败 - ${e.message}`);
    process.exitCode = 1;
  }

  await db.close();
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
