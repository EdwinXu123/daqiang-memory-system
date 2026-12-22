/**
 * SynapsePruner：永久记忆豁免 + 近重复分组
 *
 * 对应 MemoryBear 的「合并式遗忘」：容量治理时同一组近重复只降级多余的说法。
 */

import { Memory } from '../../src/data/memory';
import { SynapsePruner } from '../../src/dreaming/pruner';

function mem(overrides: Partial<Memory> & Pick<Memory, 'id' | 'content'>): Memory {
  return {
    embedding: new Array(8).fill(0),
    score: 5,
    tags: [],
    createdAt: Date.now() - 60 * 24 * 60 * 60 * 1000, // 60 天前
    updatedAt: Date.now() - 60 * 24 * 60 * 60 * 1000,
    sourceFragments: [],
    ...overrides,
  };
}

/** 生成一个与 axis 方向相同、只有少量噪声的向量（cosine 接近 1） */
function nearVector(axis: number, noise = 0.01): number[] {
  const v = new Array(8).fill(0);
  v[axis] = 1;
  v[(axis + 1) % 8] = noise;
  return v;
}

describe('SynapsePruner.selectDemotions', () => {
  it('永不降级永久记忆', () => {
    const pruner = new SynapsePruner();
    const existing: Memory[] = [
      mem({ id: 'pin-1', content: '大哥的永久事实', score: 1, isPermanent: true }),
      mem({ id: 'normal-1', content: '普通低分记忆', score: 1 }),
    ];

    const picked = pruner.selectDemotions(existing, new Map(), {
      maxCount: 0,
      batchLimit: 10,
      minAgeDays: 30,
      maxScore: 5,
    });

    expect(picked.map(m => m.id)).toEqual(['normal-1']);
  });
});

describe('SynapsePruner.partitionNearDuplicates', () => {
  it('近重复归到代表名下，代表不进归档列表', () => {
    const pruner = new SynapsePruner();
    const memories: Memory[] = [
      mem({ id: 'a', content: '大哥上周去越南出差了，待了三天', score: 5, embedding: nearVector(0) }),
      mem({ id: 'b', content: '大哥上周去越南出差，三天', score: 4, embedding: nearVector(0, 0.02) }),
      mem({ id: 'c', content: 'LanceDB 建表需要 dummyData', score: 4, embedding: nearVector(3) }),
    ];

    const { toArchive, kept, mergedInto } = pruner.partitionNearDuplicates(memories, 0.92);

    expect(kept.map(m => m.id).sort()).toEqual(['a', 'c']);
    expect(toArchive.map(m => m.id)).toEqual(['b']);
    expect(mergedInto.get('b')).toBe('a');
  });

  it('同分时长内容当代表（信息更全）', () => {
    const pruner = new SynapsePruner();
    const memories: Memory[] = [
      mem({ id: 'short', content: '越南出差', score: 5, embedding: nearVector(1) }),
      mem({ id: 'long', content: '大哥上周去越南出差了，待了三天，见了客户', score: 5, embedding: nearVector(1, 0.02) }),
    ];

    const { kept, toArchive } = pruner.partitionNearDuplicates(memories, 0.92);

    expect(kept.map(m => m.id)).toEqual(['long']);
    expect(toArchive.map(m => m.id)).toEqual(['short']);
  });

  it('零向量 / 维度不一致不参与合并（保守不误杀）', () => {
    const pruner = new SynapsePruner();
    const memories: Memory[] = [
      mem({ id: 'zero-1', content: '零向量 A', embedding: new Array(8).fill(0) }),
      mem({ id: 'zero-2', content: '零向量 B', embedding: new Array(8).fill(0) }),
      mem({ id: 'dim-4', content: '四维向量', embedding: [1, 0, 0, 0] }),
    ];

    const { kept, toArchive, mergedInto } = pruner.partitionNearDuplicates(memories, 0.92);

    expect(toArchive).toHaveLength(0);
    expect(mergedInto.size).toBe(0);
    expect(kept).toHaveLength(3);
  });

  it('接受 Float32Array 向量（真实库里 parseEmbedding 返回的就是它）', () => {
    const pruner = new SynapsePruner();
    const memories: Memory[] = [
      mem({ id: 'f32-a', content: '大哥去越南出差', score: 5, embedding: new Float32Array(nearVector(2)) as unknown as number[] }),
      mem({ id: 'f32-b', content: '大哥去越南出差了', score: 4, embedding: new Float32Array(nearVector(2, 0.02)) as unknown as number[] }),
    ];

    const { toArchive, mergedInto } = pruner.partitionNearDuplicates(memories, 0.92);

    expect(toArchive.map(m => m.id)).toEqual(['f32-b']);
    expect(mergedInto.get('f32-b')).toBe('f32-a');
  });

  it('高相似但互补细节 → 不合并，各自当代表', () => {
    const pruner = new SynapsePruner();
    const memories: Memory[] = [
      mem({ id: 'old', content: 'config.ts 中 appId 优先级错误导致抢 bot，需修改 appId、appSecret、encryptKey、verificationToken', score: 5, embedding: nearVector(4) }),
      mem({ id: 'new', content: 'config.ts 中 appId、appSecret、encryptKey、verificationToken 四个字段统一改为 fs_.xxx || process.env.FEISHU_XXX', score: 4, embedding: nearVector(4, 0.02) }),
    ];

    const { toArchive, kept, mergedInto } = pruner.partitionNearDuplicates(memories, 0.92);

    expect(toArchive).toHaveLength(0);
    expect(mergedInto.size).toBe(0);
    expect(kept.map(m => m.id).sort()).toEqual(['new', 'old']);
  });

  it('空输入返回空结果', () => {
    const pruner = new SynapsePruner();
    const result = pruner.partitionNearDuplicates([], 0.92);
    expect(result.kept).toEqual([]);
    expect(result.toArchive).toEqual([]);
    expect(result.mergedInto.size).toBe(0);
  });
});
