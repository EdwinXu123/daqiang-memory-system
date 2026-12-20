/**
 * MMR 重排序 - Maximum Marginal Relevance
 * 
 * 用于在检索结果中保持多样性，避免返回过多相似的结果
 */

import { Memory } from "../data/memory";

export interface MMRRerankOptions {
  lambda?: number;      // 相关性权重 (0-1)：score = lambda*相关性 + (1-lambda)*多样性，越高越看重相关性
  limit?: number;       // 最终返回数量
  /**
   * 时间衰减权重 (0-1)
   * 0 = 不用 recency，完全靠 mmrScore
   * 0.3 = 30% recency + 70% mmrScore
   */
  recencyWeight?: number;
  /**
   * recency 半衰期（天）
   * 默认 14 天
   */
  recencyHalfLifeDays?: number;
}

/**
 * 计算两个向量的余弦相似度
 */
function cosineSimilarity(a: number[], b: number[]): number {
  if (!a || !b || a.length !== b.length) return 0;

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  // 零向量（例如 L1 热缓存条目）除以 0 会得到 NaN，而 NaN 比较恒为 false，
  // 会让整个 MMR 选择退化成「按原顺序取」。这里显式返回 0。
  if (normA === 0 || normB === 0) return 0;

  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** 向量是否可用于相似度计算（存在且不是全零） */
function hasUsableEmbedding(e: number[] | undefined | null): boolean {
  return Array.isArray(e) && e.length > 0 && e.some(x => x !== 0);
}

export class MMRReranker {
  constructor(private options: MMRRerankOptions = {}) {
    this.options = {
      lambda: options.lambda ?? 0.5,
      limit: options.limit ?? 10,
      recencyWeight: options.recencyWeight ?? 0,
      recencyHalfLifeDays: options.recencyHalfLifeDays ?? 14
    };
  }

  /**
   * 计算时间衰减分数
   * 基于所有 recall 信号的时间加权平均
   * 
   * score = Σ(w_i × e^(-age_i / halfLife)) / Σ(w_i)
   * w_i = relevanceScore_i（带质量权重）
   */
  private computeRecencyScore(
    lastReferencedAt: number | undefined,
    signalStats: { recallCount: number; avgRelevance: number } | null
  ): number {
    const halfLifeMs = (this.options.recencyHalfLifeDays ?? 14) * 24 * 60 * 60 * 1000;
    const now = Date.now();

    if (!lastReferencedAt) return 0;

    // 基础 recency：只看最后一次召回时间
    // lastReferencedAt 可能是 BigInt（从 LanceDB 返回），需要显式转 Number
    const ageMs = now - Number(lastReferencedAt);
    const baseScore = Math.exp(-ageMs / halfLifeMs);

    // 如果没有 signalStats，直接用基础分数
    if (!signalStats || signalStats.recallCount === 0) return baseScore * 0.5;

    // 加权平均：次数越多、avgRelevance 越高，recency 越不容易衰减
    // 思路：被频繁且高质量召回的记忆，"保鲜期"更长
    const qualityFactor = Math.min(signalStats.avgRelevance * signalStats.recallCount * 0.1, 1);
    return baseScore * (0.5 + 0.5 * qualityFactor);
  }

  /**
   * MMR 重排序
   * 
   * @param results 初始检索结果
   * @param query 查询文本
   * @param queryEmbedding 查询的向量
   * @param limit 返回数量
   * @param signalStats 可选：fragmentId → recall 信号统计，用于 recency 评分
   */
  rerank(
    results: Memory[],
    queryEmbedding: number[],
    limit?: number,
    signalStats?: Map<string, { recallCount: number; avgRelevance: number; lastRecalledAt: number | null }>
  ): Memory[] {
    const maxResults = limit ?? this.options.limit!;
    const lambda = this.options.lambda!;
    const recencyWeight = this.options.recencyWeight ?? 0;

    // 即使结果数量 <= maxResults，也要应用 recency 评分（如果有信号数据）
    if (results.length <= maxResults) {
      if (recencyWeight > 0 && signalStats && signalStats.size > 0) {
        // 应用 recency 评分，但不改变顺序（只是标记 lastReferencedAt）
        return results.map(r => {
          const stats = signalStats.get(r.id);
          if (stats?.lastRecalledAt) {
            return { ...r, lastReferencedAt: stats.lastRecalledAt };
          }
          return r;
        });
      }
      return results;
    }

    const selected: Memory[] = [];
    const remaining = [...results];

    while (selected.length < maxResults && remaining.length > 0) {
      let bestScore = -Infinity;
      let bestIndex = 0;

      for (let i = 0; i < remaining.length; i++) {
        const memory = remaining[i];

        // 相关性分数：与查询的相似度；没有可用向量时退回记忆自身评分（0-10 → 0-1）
        // 精确标识符命中的 L4 原文：逐字子串匹配比向量相似度更硬，直接满分
        const relevance = (memory as any).exactMatch
          ? 1
          : hasUsableEmbedding(memory.embedding)
            ? cosineSimilarity(queryEmbedding, memory.embedding)
            : Math.min(1, Math.max(0, (memory.score ?? 0) / 10));

        // 多样性分数：与已选结果的最大不相似度
        let diversity = 1;
        // 零向量（如 L1 段落、旧数据）不能参与多样性计算：cosine 恒为 0，
        // 会被误当成「完全不相似」而拿到最大多样性加成。
        if (selected.length > 0 && hasUsableEmbedding(memory.embedding)) {
          const usable = selected.filter(s => hasUsableEmbedding(s.embedding));
          if (usable.length > 0) {
            const similarities = usable.map(s =>
              cosineSimilarity(memory.embedding, s.embedding)
            );
            diversity = 1 - Math.max(...similarities);
          }
        }

        // MMR 分数
        const mmrScore = lambda * relevance + (1 - lambda) * diversity;

        // Recency 分数
        const stats = signalStats?.get(memory.id) ?? null;
        const recencyScore = this.computeRecencyScore(
          stats?.lastRecalledAt ?? memory.lastReferencedAt,
          stats
        );

        // 综合分数
        const finalScore = recencyWeight > 0
          ? (1 - recencyWeight) * mmrScore + recencyWeight * recencyScore
          : mmrScore;

        if (finalScore > bestScore) {
          bestScore = finalScore;
          bestIndex = i;
        }
      }

      // 移动到已选列表
      selected.push(remaining[bestIndex]);
      remaining.splice(bestIndex, 1);
    }

    return selected;
  }

  /**
   * 使用已有向量计算 MMR
   * @param signalStats 可选：fragmentId → recall 信号统计
   */
  rerankWithEmbeddings(
    results: Array<Memory & { querySimilarity?: number }>,
    limit?: number,
    signalStats?: Map<string, { recallCount: number; avgRelevance: number; lastRecalledAt: number | null }>
  ): Memory[] {
    const maxResults = limit ?? this.options.limit!;
    const lambda = this.options.lambda!;
    const recencyWeight = this.options.recencyWeight ?? 0;

    if (results.length <= maxResults) {
      return results;
    }

    const selected: Memory[] = [];
    const remaining = [...results];

    while (selected.length < maxResults && remaining.length > 0) {
      let bestScore = -Infinity;
      let bestIndex = 0;

      for (let i = 0; i < remaining.length; i++) {
        const memory = remaining[i];

        // 相关性分数
        const relevance = memory.querySimilarity || 0;

        // 多样性分数
        let diversity = 1;
        // 零向量（如 L1 段落、旧数据）不能参与多样性计算：cosine 恒为 0，
        // 会被误当成「完全不相似」而拿到最大多样性加成。
        if (selected.length > 0 && hasUsableEmbedding(memory.embedding)) {
          const usable = selected.filter(s => hasUsableEmbedding(s.embedding));
          if (usable.length > 0) {
            const similarities = usable.map(s =>
              cosineSimilarity(memory.embedding, s.embedding)
            );
            diversity = 1 - Math.max(...similarities);
          }
        }

        // MMR 分数
        const mmrScore = lambda * relevance + (1 - lambda) * diversity;

        // Recency 分数
        const stats = signalStats?.get(memory.id) ?? null;
        const recencyScore = this.computeRecencyScore(
          stats?.lastRecalledAt ?? memory.lastReferencedAt,
          stats
        );

        // 综合分数
        const finalScore = recencyWeight > 0
          ? (1 - recencyWeight) * mmrScore + recencyWeight * recencyScore
          : mmrScore;

        if (finalScore > bestScore) {
          bestScore = finalScore;
          bestIndex = i;
        }
      }

      selected.push(remaining[bestIndex]);
      remaining.splice(bestIndex, 1);
    }

    return selected;
  }
}
