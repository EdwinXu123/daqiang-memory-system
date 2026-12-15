/**
 * 集成测试：type 字段在 LanceDB 中的实际读写
 */

import * as path from 'path';
import * as fs from 'fs';
import { LanceDBClient } from '../../src/data/lancedb';
import { MemoryStore } from '../../src/data/memory-store';

const TEST_DB_PATH = '/tmp/test-memory-type-' + Date.now();

describe('Memory type field - Integration', () => {
  let db: LanceDBClient;
  let store: MemoryStore;

  beforeAll(async () => {
    // 创建临时数据库
    fs.mkdirSync(TEST_DB_PATH, { recursive: true });
    db = new LanceDBClient({ dbPath: TEST_DB_PATH });
    await db.connect();
    await db.init();
    store = new MemoryStore(db);
  });

  afterAll(async () => {
    await db.close();
    // 清理临时目录
    fs.rmSync(TEST_DB_PATH, { recursive: true, force: true });
  });

  it('should add memory with type=memory', async () => {
    const id = await store.add({
      content: 'User prefers Python',
      embedding: new Array(1024).fill(0).map(() => Math.random()),
      score: 8,
      tags: ['preference'],
      type: 'memory'
    });

    const memory = await store.getById(id);
    expect(memory).not.toBeNull();
    expect(memory!.type).toBe('memory');
    expect(memory!.content).toBe('User prefers Python');
    // 时间有效期：新写入的记忆默认有效，validAt 有值
    expect(memory!.invalidAt).toBe(0);
    expect(memory!.validAt).toBeGreaterThan(0);
  });

  it('should add memory with type=resource', async () => {
    const id = await store.add({
      content: 'API documentation for project X',
      embedding: new Array(1024).fill(0).map(() => Math.random()),
      score: 7,
      tags: ['api', 'doc'],
      type: 'resource'
    });

    const memory = await store.getById(id);
    expect(memory!.type).toBe('resource');
  });

  it('should add memory with type=skill', async () => {
    const id = await store.add({
      content: 'How to create a PPT using AI',
      embedding: new Array(1024).fill(0).map(() => Math.random()),
      score: 9,
      tags: ['skill', 'ppt'],
      type: 'skill'
    });

    const memory = await store.getById(id);
    expect(memory!.type).toBe('skill');
  });

  it('should default type to memory when not specified', async () => {
    const id = await store.add({
      content: 'Old style memory without type',
      embedding: new Array(1024).fill(0).map(() => Math.random()),
      score: 5,
      tags: []
      // type not specified
    });

    const memory = await store.getById(id);
    expect(memory!.type).toBe('memory'); // should default to 'memory'
  });

  it('should add batch with mixed types', async () => {
    const ids = await store.addBatch([
      { content: 'Memory 1', embedding: new Array(1024).fill(0), score: 5, type: 'memory' },
      { content: 'Resource 1', embedding: new Array(1024).fill(0), score: 6, type: 'resource' },
      { content: 'Skill 1', embedding: new Array(1024).fill(0), score: 7, type: 'skill' }
    ]);

    expect(ids).toHaveLength(3);

    const all = await store.getAll();
    const types = all.map(m => m.type);
    expect(types).toContain('memory');
    expect(types).toContain('resource');
    expect(types).toContain('skill');
  });

  it('should query by type via full scan', async () => {
    // Add multiple memories of different types
    await store.add({
      content: 'User likes cats',
      embedding: new Array(1024).fill(0.1),
      score: 8,
      type: 'memory'
    });

    await store.add({
      content: 'Project documentation',
      embedding: new Array(1024).fill(0.2),
      score: 7,
      type: 'resource'
    });

    // Query all memories
    const all = await store.getAll();
    expect(all.length).toBeGreaterThan(0);

    // Check types are preserved
    const types = all.map(m => m.type);
    expect(types).toContain('memory');
    expect(types).toContain('resource');

    // All results should have valid type
    for (const m of all) {
      expect(['memory', 'resource', 'skill', undefined]).toContain(m.type);
    }
  });
});
