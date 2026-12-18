/**
 * Fragment Signals - Layer 4 召回信号表
 *
 * 记录每次 retrieve 调用命中的碎片
 * 用于追踪哪些碎片被频繁检索，为 Dream Loop 提供晋升依据
 */

import type { LanceDBClient } from "./lancedb";
import crypto from "crypto";
import { escapeString as escapeSqlStr } from "./db-utils";

export interface FragmentSignal {
  id: string;           // 信号记录 ID
  fragmentId: string;    // 被召回的碎片 ID
  query: string;        // 触发召回的查询文本
  queryHash: string;    // 查询文本哈希（去重用）
  relevanceScore: number; // 片段级相关性分数（0-1）
  retrievedAt: number;   // 召回时间戳
  sessionKey: string;   // 来自哪个会话
}

export interface AddSignalOptions {
  fragmentId: string;
  query: string;
  relevanceScore: number;
  sessionKey?: string;
}

export class FragmentSignalStore {
  constructor(private db: LanceDBClient) {}

  private escapeString = escapeSqlStr;

  /**
   * 记录一次召回信号
   */
  async add(options: AddSignalOptions): Promise<string> {
    const id = crypto.randomUUID();
    const queryHash = this.hashString(options.query);
    const signal: FragmentSignal = {
      id,
      fragmentId: options.fragmentId,
      query: options.query.substring(0, 500), // 限制长度
      queryHash,
      relevanceScore: options.relevanceScore,
      retrievedAt: Date.now(),
      sessionKey: options.sessionKey ?? "unknown"
    };

    try {
      await (await this.db.getSignalsTable() as any).add([signal]);
    } catch (error) {
      console.error("[FragmentSignalStore] add failed:", error);
    }

    return id;
  }

  /**
   * 批量记录召回信号（一次 retrieve 调用后使用）
   */
  async addBatch(signals: AddSignalOptions[]): Promise<void> {
    if (signals.length === 0) return;

    const now = Date.now();
    const entries = signals.map(s => ({
      id: crypto.randomUUID(),
      fragmentId: s.fragmentId,
      query: s.query.substring(0, 500),
      queryHash: this.hashString(s.query),
      relevanceScore: s.relevanceScore,
      retrievedAt: now,
      sessionKey: s.sessionKey ?? "unknown"
    }));

    try {
      await (await this.db.getSignalsTable() as any).add(entries);
    } catch (error) {
      console.error("[FragmentSignalStore] addBatch failed:", error);
    }
  }

  /**
   * 获取某个碎片被召回的次数
   */
  async getRecallCount(fragmentId: string): Promise<number> {
    try {
      const table = await this.db.getSignalsTable();
      const safeId = this.escapeString(fragmentId);
      // 列名大小写敏感，必须加反引号（这个 SQL 方言里双引号是字符串字面量，不是标识符）
      const results = await (table as any).query().where(`\`fragmentId\` = '${safeId}'`).toArray();
      return results.length;
    } catch (error) {
      console.warn(`[FragmentSignalStore] getRecallCount failed: ${(error as Error).message}`);
      return 0;
    }
  }

  /**
   * 获取某个碎片被召回的不同查询数
   */
  async getUniqueQueryCount(fragmentId: string): Promise<number> {
    try {
      const table = await this.db.getSignalsTable();
      const safeId = this.escapeString(fragmentId);
      const results = await (table as any).query().where(`\`fragmentId\` = '${safeId}'`).toArray();
      const uniqueQueries = new Set(results.map((r: any) => r.queryHash));
      return uniqueQueries.size;
    } catch (error) {
      console.warn(`[FragmentSignalStore] getUniqueQueryCount failed: ${(error as Error).message}`);
      return 0;
    }
  }

  /**
   * 获取某个碎片的所有信号
   */
  async getSignalsByFragment(fragmentId: string): Promise<FragmentSignal[]> {
    try {
      const table = await this.db.getSignalsTable();
      const safeId = this.escapeString(fragmentId);
      const results = await (table as any).query().where(`\`fragmentId\` = '${safeId}'`).toArray();
      // Int64 列读回来是 BigInt，统一转成 number，避免下游 Math.max / 比较时炸
      return results.map((r: any) => ({ ...r, retrievedAt: Number(r.retrievedAt) }));
    } catch (error) {
      console.warn(`[FragmentSignalStore] getSignalsByFragment failed: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * 获取某个碎片的信号统计数据（用于 Dream Loop 评分）
   */
  async getSignalStats(fragmentId: string): Promise<{
    recallCount: number;
    uniqueQueries: number;
    avgRelevance: number;
    lastRecalledAt: number | null;
  }> {
    const signals = await this.getSignalsByFragment(fragmentId);
    if (signals.length === 0) {
      return { recallCount: 0, uniqueQueries: 0, avgRelevance: 0, lastRecalledAt: null };
    }

    const uniqueQueries = new Set(signals.map(s => s.queryHash)).size;
    const totalRelevance = signals.reduce((sum, s) => sum + s.relevanceScore, 0);
    const lastRecalledAt = Math.max(...signals.map(s => Number(s.retrievedAt)));

    return {
      recallCount: signals.length,
      uniqueQueries,
      avgRelevance: totalRelevance / signals.length,
      lastRecalledAt
    };
  }

  /**
   * 批量获取碎片的信号统计数据（一次查全量，内存里按 ID 提取）
   * 用于 Dream Loop 避免逐条查询 DB
   */
  async getSignalStatsBatch(fragmentIds: string[]): Promise<Map<string, {
    recallCount: number;
    uniqueQueries: number;
    avgRelevance: number;
    lastRecalledAt: number | null;
  }>> {
    const allStats = await this.getAllSignalStats();
    const result = new Map();
    for (const fid of fragmentIds) {
      result.set(fid, allStats.get(fid) ?? { recallCount: 0, uniqueQueries: 0, avgRelevance: 0, lastRecalledAt: null });
    }
    return result;
  }

  /**
   * 获取所有被召回过的碎片及其信号统计
   */
  async getAllSignalStats(): Promise<Map<string, {
    recallCount: number;
    uniqueQueries: number;
    avgRelevance: number;
    lastRecalledAt: number | null;
  }>> {
    try {
      const table = await this.db.getSignalsTable();
      const results = await (table as any).query().where("1=1").toArray();

      const statsMap = new Map();

      for (const row of results) {
        const { fragmentId } = row;
        if (!statsMap.has(fragmentId)) {
          statsMap.set(fragmentId, {
            recallCount: 0,
            uniqueQueries: new Set(),
            totalRelevance: 0,
            lastRecalledAt: 0
          });
        }

        const stats = statsMap.get(fragmentId);
        stats.recallCount++;
        stats.uniqueQueries.add(row.queryHash);
        stats.totalRelevance += row.relevanceScore;
        const retrievedAt = Number(row.retrievedAt);
        if (retrievedAt > stats.lastRecalledAt) {
          stats.lastRecalledAt = retrievedAt;
        }
      }

      const result = new Map();
      for (const [fragmentId, stats] of statsMap) {
        result.set(fragmentId, {
          recallCount: stats.recallCount,
          uniqueQueries: stats.uniqueQueries.size,
          avgRelevance: stats.recallCount > 0 ? stats.totalRelevance / stats.recallCount : 0,
          lastRecalledAt: stats.lastRecalledAt
        });
      }

      return result;
    } catch (error) {
      console.error("[FragmentSignalStore] getAllSignalStats failed:", error);
      return new Map();
    }
  }

  private hashString(str: string): string {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash;
    }
    return hash.toString(36);
  }
}



