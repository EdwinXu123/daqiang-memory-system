/**
 * 降级归档管理 - Layer 3
 * 
 * 特点：
 * - 使用 LanceDB 存储（与 Layer 2 一致）
 * - 保留向量数据，方便全量检索
 * - 180天后无引用才彻底删除
 */

import type { LanceDBClient } from "./lancedb";
import { escapeString, parseEmbedding, parseSourceFragments } from "./db-utils";

export interface ArchivedMemory {
  id: string;
  content: string;
  embedding: number[];           // 保留向量，用于检索
  score: number;                // 当前评分
  reason: string;               // 降级原因
  originalScore: number;         // 被降级前的评分
  demotedAt: number;            // 降级时间戳
  lastReferenced: number;       // 最后被引用时间
  nextReviewAt: number;         // 下次审查时间（180天后）
  sourceFragments: string[];    // 来源碎片 IDs
}

export interface AddArchiveOptions {
  id?: string;                  // 省略则生成新 ID（容量治理会复用 L2 原 ID）
  content: string;
  embedding: number[];
  score: number;
  reason: string;
  originalScore: number;
  sourceFragments?: string[];
}

export class ArchiveStore {
  // 缓存：避免同一 TTL 内重复 getAll()
  private cache: {
    archives: ArchivedMemory[];
    timestamp: number;
  } | null = null;
  private readonly CACHE_TTL_MS = 10000;

  constructor(private db: LanceDBClient) {
    // L3 FTS 使用 LanceDB 原生，无需 JS BM25
  }

  private escapeString = escapeString;

  /**
   * 添加归档（从 Layer 2 降级）
   */
  async add(options: AddArchiveOptions & { id?: string }): Promise<string> {
    const id = options.id || crypto.randomUUID();  // 复用原 ID 去重
    const now = Date.now();

    // 幂等：容量治理/失效归档是「先写 L3 再删 L2」，若上次删 L2 失败，
    // 下一轮会用同一 id 再写一次。已存在就跳过，避免 L3 出现同 id 重复行。
    if (options.id) {
      const existing = await this.getById(options.id);
      if (existing) {
        console.warn(`[ArchiveStore] ${options.id} 已在 L3，跳过重复归档`);
        return options.id;
      }
    }

    const archive: ArchivedMemory = {
      id,
      content: options.content,
      embedding: options.embedding || new Array(1024).fill(0),
      score: options.score,
      reason: options.reason,
      originalScore: options.originalScore,
      demotedAt: now,
      lastReferenced: now,
      nextReviewAt: now + 180 * 24 * 60 * 60 * 1000,
      sourceFragments: options.sourceFragments ?? []
    };

    await (await this.db.getArchiveTable() as any).add([archive]);
    
    // 清除缓存，确保下次 getAll 时获取最新数据
    this.cache = null;
    
    return id;
  }

  /**
   * 批量添加归档
   */
  async addBatch(archives: AddArchiveOptions[]): Promise<string[]> {
    const now = Date.now();
    const entries = archives.map(options => ({
      id: options.id ?? crypto.randomUUID(),
      content: options.content,
      embedding: options.embedding || new Array(1024).fill(0),
      score: options.score,
      reason: options.reason,
      originalScore: options.originalScore,
      demotedAt: now,
      lastReferenced: now,
      // nextReviewAt 在 schema 里是非空 Int64，批量写入也必须给值（与 add 保持一致）
      nextReviewAt: now + 180 * 24 * 60 * 60 * 1000,
      sourceFragments: options.sourceFragments ?? []
    }));

    if (entries.length > 0) {
      await (await this.db.getArchiveTable() as any).add(entries);
    }
    
    // 清除缓存
    this.cache = null;

    return entries.map(e => e.id);
  }

  /**
   * 根据 ID 获取归档
   */
  async getById(id: string): Promise<ArchivedMemory | null> {
    const table = await this.db.getArchiveTable();
    const safeId = this.escapeString(id);
    const results = await (table as any).query().where(`id = '${safeId}'`).toArray();
    const archives = this.parseArchives(results);
    return archives.length > 0 ? archives[0] : null;
  }

  /**
   * 获取所有归档（带缓存）
   */
  async getAll(): Promise<ArchivedMemory[]> {
    const now = Date.now();
    if (this.cache && (now - this.cache.timestamp) < this.CACHE_TTL_MS) {
      // 返回副本：调用方常对结果排序/截断/删元素，直接给缓存数组会把它改脏
      return [...this.cache.archives];
    }
    const table = await this.db.getArchiveTable();
    const results = await (table as any).query().where('true').toArray(); // 取消 10000 截断，避免 Layer3 检索与归档清理漏数据
    const archives = this.parseArchives(results);
    this.cache = { archives, timestamp: now };
    return [...archives];
  }

  /**
   * 更新引用时间
   */
  async updateReferenceTime(id: string): Promise<void> {
    const table = await this.db.getArchiveTable();
    const now = Date.now();
    const safeId = this.escapeString(id);
    await (table as any).update({
      where: `id = '${safeId}'`,
      values: {
        lastReferenced: now
      }
    } as any);
    
    // 清除缓存
    this.cache = null;
  }

  /**
   * 180 天到期复审：只报告 + 续期，从不删除。
   *
   * L3 是冷存储：归档时记下 nextReviewAt = 降级日 + 180 天。到期时：
   * - lastReferenced > demotedAt → 冷藏期间确实被检索取用过，单独统计
   * - 无论是否被用过，都把 nextReviewAt 推到下一个 180 天（不删任何数据）
   * 是否要自动清理由人看报告后决定，代码不替人做不可逆的事。
   */
  async reviewDueArchives(
    opts: { now?: number; graceDays?: number; dryRun?: boolean } = {}
  ): Promise<{ due: number; referenced: number; renewed: number }> {
    const now = opts.now ?? Date.now();
    const graceDays = opts.graceDays ?? 180;
    const table = await this.db.getArchiveTable();

    let rows: any[] = [];
    try {
      // 列名大小写敏感，必须加反引号
      rows = await (table as any).query().where(`\`nextReviewAt\` <= ${now}`).toArray();
    } catch (e) {
      console.warn(`[ArchiveStore] 复审查询失败: ${(e as Error).message}`);
      return { due: 0, referenced: 0, renewed: 0 };
    }

    if (rows.length === 0) {
      return { due: 0, referenced: 0, renewed: 0 };
    }

    // 归档时 lastReferenced = demotedAt；被检索命中过才会被 updateReferenceTime 推高
    const referenced = rows.filter(r => Number(r.lastReferenced) > Number(r.demotedAt)).length;

    let renewed = 0;
    if (!opts.dryRun) {
      const nextReviewAt = now + graceDays * 24 * 60 * 60 * 1000;
      const ids = rows.map(r => String(r.id));

      // 分批更新，避免一次 IN 列表过长
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100);
        const idList = chunk.map(id => `'${this.escapeString(id)}'`).join(",");
        try {
          await (table as any).update({
            where: `id IN (${idList})`,
            // Int64 用字符串写，避免 BigInt 不被 toSQL 支持
            valuesSql: { nextReviewAt: String(nextReviewAt) }
          });
          renewed += chunk.length;
        } catch (e) {
          console.warn(`[ArchiveStore] 复审续期失败(${chunk.length} 条): ${(e as Error).message}`);
        }
      }
      this.cache = null;
    }

    console.log(
      `[ArchiveStore] 180 天复审：到期 ${rows.length} 条，其中 ${referenced} 条冷藏期间被取用过；` +
      (opts.dryRun ? "dry-run 未写入" : `已续期 ${renewed} 条（不删除任何数据）`)
    );

    return { due: rows.length, referenced, renewed };
  }

  /**
   * 删除归档
   */
  async delete(id: string): Promise<void> {
    const table = await this.db.getArchiveTable();
    const safeId = this.escapeString(id);
    await (table as any).delete(`id = '${safeId}'`);
    
    // 清除缓存
    this.cache = null;
  }

  /**
   * 获取归档总数
   */
  async count(): Promise<number> {
    const table = await this.db.getArchiveTable();
    return await table.countRows();
  }

  /**
   * 向量检索 + BM25 混合检索
   * 修复：向量搜索用原生索引，BM25 用预建索引（与 L2 一致）
   */
  async search(
    queryEmbedding: number[],
    queryText: string,
    limit: number = 10
  ): Promise<Array<ArchivedMemory & { vectorScore: number; bm25Score: number }>> {
    // 1. 向量检索：使用 LanceDB 原生索引，不全量加载
    // 全 0 向量（embedding 服务不可用时的降级值）不参与向量检索，只走 FTS
    const table = await this.db.getArchiveTable();
    // 空表短路：Lance 对空表做 FTS 会报 "Cannot read empty range"，也不会有任何结果
    const rowCount = typeof (table as any).countRows === "function" ? await (table as any).countRows() : -1;
    if (rowCount === 0) return [];
    const hasVector = queryEmbedding.some(v => v !== 0);
    const vectorResults = hasVector
      ? await (table as any).vectorSearch(queryEmbedding).limit(limit * 2).toArray()
      : [];
    const archives = this.parseArchives(vectorResults);
    
    // 2. 计算向量分数：用真实余弦相似度，而不是按名次编的 1 - i/n
    //    （名次分和「有多像」无关，会让 MMR/阈值/跨层合并全按错误的分数算）
    const withVectorScore = archives.map((archive) => ({
      ...archive,
      vectorScore: this.cosineSimilarity(queryEmbedding, archive.embedding ?? []),
      bm25Score: 0
    }));

    // 3. FTS 检索（LanceDB 原生，不走全量加载）
    if (queryText.trim()) {
      try {
        const ftsResultRows: any[] = await (table as any).search(queryText, 'fts', ['content']).limit(limit * 2).toArray();
        const ftsMap = new Map<string, number>(
          (ftsResultRows || []).map((r: any) => [r.id, this.normalizeFtsScore(r._score)])
        );

        // 合并 FTS 分数
        withVectorScore.forEach(a => {
          const score = ftsMap.get(a.id);
          if (score !== undefined) {
            a.bm25Score = score;
          }
        });

        // 纯 FTS 命中也要召回：只合并分数会让「向量没搜到、关键词精确命中」的归档永远查不到
        const vectorIds = new Set(withVectorScore.map(a => a.id));
        for (const row of ftsResultRows || []) {
          if (vectorIds.has(row.id)) continue;
          const [parsed] = this.parseArchives([row]);
          if (!parsed) continue;
          withVectorScore.push({
            ...parsed,
            vectorScore: 0,
            bm25Score: ftsMap.get(row.id) ?? 0
          });
        }
      } catch (error) {
        console.warn(`[ArchiveStore] FTS search failed: ${(error as Error).message}`);
      }
    }

    // 合并分数：向量 0.7 + BM25 0.3
    return withVectorScore
      .map(a => ({
        ...a,
        combinedScore: a.vectorScore * 0.7 + a.bm25Score * 0.3
      }))
      .filter(a => a.combinedScore > 0)
      .sort((a, b) => b.combinedScore - a.combinedScore)
      .slice(0, limit);
  }

  /**
   * 获取最近的归档（按降级时间）
   */
  async getRecent(limit: number = 100): Promise<ArchivedMemory[]> {
    const all = await this.getAll();
    return all
      .sort((a, b) => b.demotedAt - a.demotedAt)
      .slice(0, limit);
  }

  /**
   * 解析归档数据
   */
  private parseArchives(results: any[]): ArchivedMemory[] {
    return results.map(r => ({
      id: r.id,
      content: r.content,
      embedding: this.parseEmbedding(r.embedding),
      score: Number(r.score),
      reason: r.reason || "",
      originalScore: Number(r.originalScore) || 0,
      demotedAt: Number(r.demotedAt),
      lastReferenced: Number(r.lastReferenced),
      nextReviewAt: Number(r.nextReviewAt) || 0,
      sourceFragments: this.parseSourceFragments(r.sourceFragments)
    } as ArchivedMemory));
  }

  private parseEmbedding = parseEmbedding;

  /** 余弦相似度；维度不一致或空向量返回 0 */
  private cosineSimilarity(a: number[], b: number[]): number {
    if (!a.length || a.length !== b.length) return 0;
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    if (na === 0 || nb === 0) return 0;
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
  }

  /**
   * 归一化 LanceDB FTS 分值到 0-1 之间
   */
  private normalizeFtsScore(rawScore: number): number {
    if (!rawScore || rawScore <= 0) return 0;
    return 1 / (1 + Math.exp(-rawScore / 5));
  }

  private parseSourceFragments = parseSourceFragments;
}

