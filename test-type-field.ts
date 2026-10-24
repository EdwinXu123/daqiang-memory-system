/**
 * 手动验证 type 字段功能
 */

import * as path from 'path';
import * as fs from 'fs';
import { LanceDBClient } from './src/data/lancedb';
import { MemoryStore } from './src/data/memory-store';

async function main() {
  const TEST_DB_PATH = '/tmp/test-memory-type-' + Date.now();

  try {
    console.log('🧪 测试 type 字段支持...\n');

    // 创建临时数据库
    fs.mkdirSync(TEST_DB_PATH, { recursive: true });
    const db = new LanceDBClient({ dbPath: TEST_DB_PATH });
    await db.connect();
    await db.init();
    const store = new MemoryStore(db);

    // 测试 1: 添加 memory 类型
    console.log('1️⃣  添加 memory 类型...');
    const memoryId = await store.add({
      content: '用户喜欢用 Python',
      embedding: new Array(1024).fill(0).map(() => Math.random()),
      score: 8,
      tags: ['偏好'],
      type: 'memory'
    });
    const memory = await store.getById(memoryId);
    console.log(`   ✅ ID: ${memoryId}, type: ${memory!.type}`);
    if (memory!.type !== 'memory') throw new Error('memory type 错误');

    // 测试 2: 添加 resource 类型
    console.log('2️⃣  添加 resource 类型...');
    const resourceId = await store.add({
      content: '项目 API 文档',
      embedding: new Array(1024).fill(0).map(() => Math.random()),
      score: 7,
      tags: ['api'],
      type: 'resource'
    });
    const resource = await store.getById(resourceId);
    console.log(`   ✅ ID: ${resourceId}, type: ${resource!.type}`);
    if (resource!.type !== 'resource') throw new Error('resource type 错误');

    // 测试 3: 添加 skill 类型
    console.log('3️⃣  添加 skill 类型...');
    const skillId = await store.add({
      content: '如何用 AI 生成 PPT',
      embedding: new Array(1024).fill(0).map(() => Math.random()),
      score: 9,
      tags: ['技能'],
      type: 'skill'
    });
    const skill = await store.getById(skillId);
    console.log(`   ✅ ID: ${skillId}, type: ${skill!.type}`);
    if (skill!.type !== 'skill') throw new Error('skill type 错误');

    // 测试 4: 不指定 type（向后兼容）
    console.log('4️⃣  不指定 type（默认 memory）...');
    const oldId = await store.add({
      content: '旧格式记忆',
      embedding: new Array(1024).fill(0).map(() => Math.random()),
      score: 5
      // 不指定 type
    });
    const oldMemory = await store.getById(oldId);
    console.log(`   ✅ ID: ${oldId}, type: ${oldMemory!.type}`);
    if (oldMemory!.type !== 'memory') throw new Error('默认 type 应该是 memory');

    // 测试 5: 批量添加
    console.log('5️⃣  批量添加混合类型...');
    const ids = await store.addBatch([
      { content: '记忆 A', embedding: new Array(1024).fill(0), score: 5, type: 'memory' },
      { content: '资源 A', embedding: new Array(1024).fill(0), score: 6, type: 'resource' },
      { content: '技能 A', embedding: new Array(1024).fill(0), score: 7, type: 'skill' }
    ]);
    const all = await store.getAll();
    const types = all.map(m => m.type);
    console.log(`   ✅ 添加了 ${ids.length} 条，当前总数: ${all.length}`);
    console.log(`   类型分布: memory=${types.filter(t => t === 'memory').length}, resource=${types.filter(t => t === 'resource').length}, skill=${types.filter(t => t === 'skill').length}`);

    // 清理
    await db.close();
    fs.rmSync(TEST_DB_PATH, { recursive: true, force: true });

    console.log('\n✅ 所有测试通过！\n');
    process.exit(0);
  } catch (error) {
    console.error('\n❌ 测试失败:', error);
    process.exit(1);
  }
}

main();
