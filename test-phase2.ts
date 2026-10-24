/**
 * Phase 2 测试：L0/L1 摘要支持
 */

import { Memory, AddMemoryOptions } from './src/data/memory';

console.log('🧪 Phase 2 测试：L0/L1 摘要支持\n');

// 测试 1: Memory 接口有 abstract 和 overview 字段
const memoryWithSummary: Memory = {
  id: 'test-1',
  content: '大哥在 2026-08-24 决定使用 Agnes AI 作为主要模型提供商，API key 是 sk-Og0T...rGWE，base_url 是 https://apihub.agnes-ai.com/v1',
  embedding: new Array(1024).fill(0),
  score: 9,
  tags: ['决策', '模型'],
  createdAt: Date.now(),
  updatedAt: Date.now(),
  sourceFragments: [],
  type: 'memory',
  abstract: '使用 Agnes AI 作为主模型提供商',
  overview: '2026-08-24 决定：使用 agnes-2.5-flash 作为主要文本模型，API base_url 为 https://apihub.agnes-ai.com/v1'
};

console.log('✅ Test 1: Memory 接口有 abstract 和 overview 字段');
console.log(`   abstract: ${memoryWithSummary.abstract}`);
console.log(`   overview: ${memoryWithSummary.overview?.substring(0, 50)}...`);

// 测试 2: 不带摘要的记忆（向后兼容）
const memoryWithoutSummary: Memory = {
  id: 'test-2',
  content: '旧格式记忆',
  embedding: new Array(1024).fill(0),
  score: 5,
  tags: [],
  createdAt: Date.now(),
  updatedAt: Date.now(),
  sourceFragments: []
  // 没有 abstract/overview
};

console.log('\n✅ Test 2: 不带摘要的记忆（向后兼容）');
console.log(`   abstract: ${memoryWithoutSummary.abstract}`);
console.log(`   overview: ${memoryWithoutSummary.overview}`);

// 测试 3: AddMemoryOptions 支持 abstract/overview
const addOptions: AddMemoryOptions = {
  content: '新项目',
  embedding: new Array(1024).fill(0),
  score: 7,
  type: 'resource',
  abstract: '新项目介绍',
  overview: '这是一个关于 XX 的新项目...'
};

console.log('\n✅ Test 3: AddMemoryOptions 支持 abstract/overview');
console.log(`   abstract: ${addOptions.abstract}`);
console.log(`   overview: ${addOptions.overview}`);

console.log('\n🎉 Phase 2 所有测试通过！\n');
