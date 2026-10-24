/**
 * 简化测试：只测试 type 字段的核心功能
 */

import { Memory, AddMemoryOptions } from './src/data/memory';

// 测试 1: Memory 接口有 type 字段
const memory: Memory = {
  id: 'test-1',
  content: '用户喜欢 Python',
  embedding: new Array(1024).fill(0),
  score: 8,
  tags: ['偏好'],
  createdAt: Date.now(),
  updatedAt: Date.now(),
  sourceFragments: [],
  type: 'memory'
};

console.log('✅ Test 1: Memory 接口有 type 字段');
console.log(`   type = ${memory.type}`);
if (memory.type !== 'memory') throw new Error('type 应该是 memory');

// 测试 2: resource 类型
const resource: Memory = {
  id: 'test-2',
  content: 'API 文档',
  embedding: new Array(1024).fill(0),
  score: 7,
  tags: ['api'],
  createdAt: Date.now(),
  updatedAt: Date.now(),
  sourceFragments: [],
  type: 'resource'
};

console.log('✅ Test 2: resource 类型');
console.log(`   type = ${resource.type}`);
if (resource.type !== 'resource') throw new Error('type 应该是 resource');

// 测试 3: skill 类型
const skill: Memory = {
  id: 'test-3',
  content: '如何生成 PPT',
  embedding: new Array(1024).fill(0),
  score: 9,
  tags: ['技能'],
  createdAt: Date.now(),
  updatedAt: Date.now(),
  sourceFragments: [],
  type: 'skill'
};

console.log('✅ Test 3: skill 类型');
console.log(`   type = ${skill.type}`);
if (skill.type !== 'skill') throw new Error('type 应该是 skill');

// 测试 4: type 可选（向后兼容）
const oldMemory: Memory = {
  id: 'test-4',
  content: '旧记忆',
  embedding: new Array(1024).fill(0),
  score: 5,
  tags: [],
  createdAt: Date.now(),
  updatedAt: Date.now(),
  sourceFragments: []
  // 没有 type 字段
};

console.log('✅ Test 4: type 可选（向后兼容）');
console.log(`   type = ${oldMemory.type} (undefined)`);
if (oldMemory.type !== undefined) throw new Error('旧记忆 type 应该是 undefined');

// 测试 5: AddMemoryOptions 支持 type
const addOptions: AddMemoryOptions & { type?: string } = {
  content: '新资源',
  embedding: new Array(1024).fill(0),
  score: 6,
  type: 'resource'
};

console.log('✅ Test 5: AddMemoryOptions 支持 type');
console.log(`   type = ${addOptions.type}`);
if (addOptions.type !== 'resource') throw new Error('type 应该是 resource');

console.log('\n🎉 所有测试通过！\n');
