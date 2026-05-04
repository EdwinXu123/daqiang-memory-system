/**
 * 修剪器 - SynapsePruner
 * 
 * 职责（2026-05-01 精简）：
 * - 只看新碎片产生的记忆（Dream Loop 传入的）
 * - 评分 ≥ coldStartMinScore 的 → 保留到 L2
 * - 评分 < coldStartMinScore 的 → 跳过
 * - 旧 L2 记忆不做任何修剪（不删不降级）
 */

import { Memory } from "../data/memory";

export interface PruneResult {
  toKeep: Memory[];      // 保留在 Layer 2
}

export interface PruneOptions {
  maxMemoryLines: number;     // MEMORY.md 最大行数
  // 冷启动参数
  coldStartMinScore: number;   // 冷启动晋升门槛（LLM 评分 ≥ 此值即可晋升，满分10）
}

const DEFAULT_OPTIONS: PruneOptions = {
  maxMemoryLines: 200,
  coldStartMinScore: 5,
};

export class SynapsePruner {
  constructor(private options: Partial<PruneOptions> = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  /**
   * 修剪：只看新碎片产生的记忆
   * - 评分 ≥ coldStartMinScore 的 → toKeep（写入 L2）
   * - 评分 < coldStartMinScore 的 → 跳过（不进 L2）
   * - dreamloop 统一标记碎片 dreamed，下次不处理
   * - 旧 L2 记忆不做任何修剪
   */
  pruneWithSignals(
    consolidated: Memory[],
    existingMemories: Memory[],
    signalStats: Map<string, any>,
    maxLines?: number,
    newMemoryIds?: Set<string>
  ): PruneResult {
    const maxMemoryLines = maxLines ?? this.options.maxMemoryLines ?? 200;
    const newMemoryIdSet = newMemoryIds ?? new Set<string>();

    const toKeep: Memory[] = [];

    for (const mem of consolidated) {
      // 只处理新碎片产生的记忆，旧 L2 记忆跳过
      if (!newMemoryIdSet.has(mem.id)) continue;

      if (mem.score >= (this.options.coldStartMinScore ?? 5)) {
        toKeep.push(mem);
      }
      // 评分不够 → 直接跳过，不进 L2
    }

    // 按行数限制裁剪
    const trimmedKeep = this.trimByLines(toKeep, maxMemoryLines);

    return { toKeep: trimmedKeep };
  }

  /**
   * 按行数限制裁剪记忆
   */
  private trimByLines(memories: Memory[], maxLines: number): Memory[] {
    const sorted = [...memories].sort((a, b) => b.score - a.score);
    const result: Memory[] = [];
    let totalLines = 0;

    for (const mem of sorted) {
      const lines = mem.content.split("\n").length;
      if (totalLines + lines <= maxLines) {
        result.push(mem);
        totalLines += lines;
      } else {
        break;
      }
    }

    return result;
  }
}
