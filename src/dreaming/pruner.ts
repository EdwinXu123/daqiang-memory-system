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
import { isCoveredBy } from "../utils/content-normalize";

export interface PruneResult {
  toKeep: Memory[];      // 保留在 Layer 2
}

export interface SignalBoostConfig {
  /** recallCount 达到此值时加分，上限 maxBonus */
  recallCountThreshold: number;
  /** uniqueQueryCount 达到此值时加分 */
  uniqueQueryThreshold: number;
  /** 最大加分值（封顶） */
  maxBonus: number;
  /** 零召回的未 dreamed 碎片是否降分 */
  penalizeNoRecall: boolean;
}

export interface PruneOptions {
  maxMemoryTextLines: number;     // MEMORY.md 最大行数（行数口径，与 MemoryMDStore 的 100 条上限不是一回事）
  // 冷启动参数
  coldStartMinScore: number;   // 冷启动晋升门槛（LLM 评分 ≥ 此值即可晋升，满分10）
  // 信号权重配置
  signalBoost?: SignalBoostConfig;
}

const DEFAULT_OPTIONS: PruneOptions = {
  maxMemoryTextLines: 200,
  coldStartMinScore: 5,
  signalBoost: {
    recallCountThreshold: 3,
    uniqueQueryThreshold: 3,
    maxBonus: 2,
    penalizeNoRecall: true,
  },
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
  /**
   * 根据信号统计计算分数奖励（-1 到 +2）
   * 高频召回 → 加分，零召回未 dreamed → 降分
   */
  private signalBoost(memId: string, stats: { recallCount: number; uniqueQueries: number }, cfg: SignalBoostConfig): number {
    let bonus = 0;

    // 高频召回 → 加分
    if (stats.recallCount >= cfg.recallCountThreshold) {
      bonus += Math.min(cfg.maxBonus, Math.floor(stats.recallCount / cfg.recallCountThreshold));
    }

    // 多角度搜索 → 加分
    if (stats.uniqueQueries >= cfg.uniqueQueryThreshold) {
      bonus += Math.min(cfg.maxBonus, Math.floor(stats.uniqueQueries / cfg.uniqueQueryThreshold));
    }

    // 零召回但未 dreams → 降分（可能是 bad embedding 或不重要）
    if (cfg.penalizeNoRecall && stats.recallCount === 0) {
      bonus -= 1;
    }

    // bonus 范围：[-1, +2]，与函数注释一致
    return Math.max(-1, Math.min(2, bonus));
  }

  pruneWithSignals(
    consolidated: Memory[],
    existingMemories: Memory[],
    signalStats: Map<string, any>,
    maxLines?: number,
    newMemoryIds?: Set<string>
  ): PruneResult {
    const maxMemoryTextLines = maxLines ?? this.options.maxMemoryTextLines ?? 200;
    const newMemoryIdSet = newMemoryIds ?? new Set<string>();
    const signalCfg = this.options.signalBoost;

    const toKeep: Memory[] = [];

    for (const mem of consolidated) {
      // 只处理新碎片产生的记忆，旧 L2 记忆跳过
      if (!newMemoryIdSet.has(mem.id)) continue;

      // 信号权重调整
      let adjustedScore = mem.score;
      if (signalCfg) {
        // 没有信号记录 = 从未被检索过（新记忆就是这样），不能等同于「零召回」去扣分，
        // 否则每条新记忆都被扣 1 分，实际门槛从 5 悄悄涨到 6
        // （dreamloop 传进来的还是落库前的临时 id，永远查不到信号）。
        const stats = signalStats.get(mem.id);
        if (stats) {
          adjustedScore = mem.score + this.signalBoost(mem.id, stats, signalCfg);
        }
      }

      if (adjustedScore >= (this.options.coldStartMinScore ?? 5)) {
        toKeep.push(mem);
      }
      // 评分不够 → 直接跳过，不进 L2
    }

    // 按行数限制裁剪
    const trimmedKeep = this.trimByLines(toKeep, maxMemoryTextLines);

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
      }
      // 放不下就跳过这一条：break 会让一条长记忆把后面所有短记忆一起丢掉
    }

    return result;
  }

  /**
   * 选出应该从 L2 降级到 L3 的老记忆（容量治理）
   *
   * 背景：2026-10-24 修复。原先 pruner 只筛"新记忆要不要进 L2"，对 L2 存量只增不减，
   * 一天涨 90 条 → 一年三万多条，检索和 L1 重建都会越来越慢。
   *
   * 只挑「安全降级」的：低分 + 足够老 + 近期没被搜到过。
   * 降级到 L3 不等于删除 —— L3 仍在检索范围内，被搜到会自动恢复回 L2。
   *
   * @param existing      当前 L2 全量记忆
   * @param signalStats   召回统计（key = memory id）
   * @param opts          maxCount 容量上限 / batchLimit 单次最多降多少 / minAgeDays 最小年龄 / maxScore 最高可降分数
   */
  selectDemotions(
    existing: Memory[],
    signalStats: Map<string, { recallCount: number; lastRecalledAt: number | null }>,
    opts: { maxCount: number; batchLimit: number; minAgeDays: number; maxScore: number }
  ): Memory[] {
    const overflow = existing.length - opts.maxCount;
    if (overflow <= 0) return [];

    const now = Date.now();
    const minAgeMs = opts.minAgeDays * 24 * 60 * 60 * 1000;
    const recentRecallWindowMs = 90 * 24 * 60 * 60 * 1000; // 90 天内被搜到过的保留

    const candidates = existing.filter(m => {
      if (m.isPermanent) return false;                                // 永久记忆不动
      if ((m.score ?? 0) > opts.maxScore) return false;              // 分数还行的不动
      const created = m.createdAt || m.updatedAt || 0;
      if (now - created < minAgeMs) return false;                    // 新记忆不动
      const st = signalStats.get(m.id);
      const recalls = st?.recallCount ?? 0;
      if (recalls > 0) {
        const last = st?.lastRecalledAt ?? 0;
        if (now - last < recentRecallWindowMs) return false;         // 近期被搜到过 → 保留
      }
      return true;
    });

    // 最该走的排前面：分数低的先走 → 同分里最老的先走
    candidates.sort((a, b) => ((a.score ?? 0) - (b.score ?? 0)) || ((a.createdAt ?? 0) - (b.createdAt ?? 0)));

    return candidates.slice(0, Math.min(overflow, opts.batchLimit));
  }

  /**
   * 近重复分组：同一组只留一条代表，其余标记为可归档（借鉴 MemoryBear 的「合并式遗忘」）。
   *
   * 为什么需要：容量治理一次挑 200 条时，里面常常是同一件事的多个说法
   * （飞书格式 40 个变体、越南出差 15 条）。全归档 = 把同一份信息降级 N 次，
   * L3 里堆一堆近重复，还挤掉了真正不同的旧记忆。
   *
   * 策略：按分数降序、同分按内容长度降序，逐个与已保留的代表比 cosine；
   * ≥ threshold 判定为近重复，归到代表名下。代表本轮不降级（下一轮再评估）。
   * 阈值默认 0.92，与 MemoryStore 的语义查重同口径（真重复 ≥0.927，不同事实 ≤0.773）。
   *
   * 零向量 / 维度不一致 / 缺向量 → 无法比较，各自当独立代表（保守，不误杀）。
   */
  partitionNearDuplicates(
    memories: Memory[],
    threshold = 0.92
  ): { toArchive: Memory[]; kept: Memory[]; mergedInto: Map<string, string> } {
    const sorted = [...memories].sort(
      (a, b) => ((b.score ?? 0) - (a.score ?? 0)) || (b.content.length - a.content.length)
    );

    const kept: Memory[] = [];
    const toArchive: Memory[] = [];
    const mergedInto = new Map<string, string>();

    for (const mem of sorted) {
      const emb = mem.embedding;

      let match: Memory | null = null;
      if (isUsableEmbedding(emb)) {
        for (const rep of kept) {
          const repEmb = rep.embedding;
          if (!isUsableEmbedding(repEmb) || repEmb.length !== emb.length) continue;
          if (cosineSimilarity(emb, repEmb) < threshold) continue;
          // 向量相似 ≠ 同一件事（2026-12-15 全库核验：0.98 的两次不同出差）。
          // 只有新内容已被代表条目覆盖才归并；互补细节各自当代表，本轮都不降级。
          if (!isCoveredBy(mem.content, rep.content)) continue;
          match = rep;
          break;
        }
      }

      if (match) {
        mergedInto.set(mem.id, match.id);
        toArchive.push(mem);
      } else {
        kept.push(mem);
      }
    }

    return { toArchive, kept, mergedInto };
  }
}

/**
 * 向量是否可用于比较。
 *
 * ⚠️ 必须接受 TypedArray：parseEmbedding 声明返回 number[]，但从 LanceDB 读回来
 * 实际是 Float32Array（Arrow 的 toArray() 是 typed array，.map 后仍是）。只认
 * Array.isArray 会让真实库里的每一条都判定「不可比较」，近重复归并静默失效。
 */
function isUsableEmbedding(e: unknown): e is ArrayLike<number> {
  if (!e || typeof (e as ArrayLike<number>).length !== 'number') return false;
  const arr = e as ArrayLike<number>;
  if (arr.length === 0) return false;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] !== 0) return true;
  }
  return false;
}

/** 余弦相似度；零向量返回 0（表示不可比较） */
function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
