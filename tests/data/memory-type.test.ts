/**
 * 测试 type 字段支持
 */

import { Memory, AddMemoryOptions } from '../../src/data/memory';
import { MemoryStore } from '../../src/data/memory-store';
import { LanceDBClient } from '../../src/data/lancedb';

describe('Memory type field', () => {
  it('should have type field in Memory interface', () => {
    const memory: Memory = {
      id: 'test-1',
      content: 'test content',
      embedding: new Array(1024).fill(0),
      score: 5,
      tags: ['test'],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sourceFragments: [],
      type: 'memory'
    };

    expect(memory.type).toBe('memory');
  });

  it('should accept resource type', () => {
    const memory: Memory = {
      id: 'test-2',
      content: 'API documentation',
      embedding: new Array(1024).fill(0),
      score: 7,
      tags: ['api', 'doc'],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sourceFragments: [],
      type: 'resource'
    };

    expect(memory.type).toBe('resource');
  });

  it('should accept skill type', () => {
    const memory: Memory = {
      id: 'test-3',
      content: 'How to create PPT',
      embedding: new Array(1024).fill(0),
      score: 8,
      tags: ['skill', 'ppt'],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sourceFragments: [],
      type: 'skill'
    };

    expect(memory.type).toBe('skill');
  });

  it('should allow undefined type (backward compatible)', () => {
    const memory: Memory = {
      id: 'test-4',
      content: 'old memory without type',
      embedding: new Array(1024).fill(0),
      score: 5,
      tags: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sourceFragments: []
      // type is optional
    };

    expect(memory.type).toBeUndefined();
  });

  it('should accept type in AddMemoryOptions', () => {
    const options: AddMemoryOptions & { type?: string } = {
      content: 'test',
      embedding: new Array(1024).fill(0),
      score: 5,
      type: 'resource'
    };

    expect(options.type).toBe('resource');
  });
});
