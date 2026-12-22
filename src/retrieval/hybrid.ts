/**
 * 混合检索 - Layer 1 + Layer 2 + Layer 3 统一检索
 *
 * Layer 1 保留 JS BM25（最多 100 条，读文件即可）
 * Layer 2 的关键词检索也用 JS BM25（中文 bigram）：LanceDB 默认分词器不切中文，
 * 原生 FTS 对中文召回率实测只有 0-6%。Layer 3/4 仍用 LanceDB 原生 FTS。
 */

import crypto from 'crypto';
import { ArchiveStore } from "../data/archive";
import { MemoryMDStore } from "../data/memory-md";
import { BM25Retriever } from "./bm25";
import { Memory } from "../data/memory";
import { QueryRewriter } from "./query-rewriter";
import { parseEmbedding, parseTags, parseSourceFragments, escapeString } from "../data/db-utils";

export interface RetrievalOptions {
  vectorWeight?: number;    // 向量检索权重
  keywordWeight?: number;   // 关键词检索权重
  limit?: number;           // 返回数量
  minScore?: number;        // 最低相关性分数
  useBM25?: boolean;        // 是否使用 BM25 检索（默认 true）
  useLayer3?: boolean;      // 是否检索 Layer 3（默认 true）
  useLayer1?: boolean;      // 是否检索 Layer 1（默认 true）
  target_type?: 'memory' | 'resource' | 'skill' | 'all'; // 按类型过滤
  include_abstract?: boolean; // 是否包含 L0 摘要（默认 true）
  include_overview?: boolean; // 是否包含 L1 概览（默认 true）
  mmrLambda?: number;       // MMR 相关性权重（默认 0.5，来自 config.retrieval.mmrLambda）
  fusionMode?: "weighted" | "rrf"; // 融合方式：加权和（默认）或倒数名次融合
  l4Fallback?: "auto" | "always" | "off"; // L4 兜底触发方式（默认 auto：主力结果不足时）
}

/**
 * 带 L0/L1 摘要的记忆条目
 */
export interface MemoryWithSummary extends Memory {
  /** L0 一句话摘要 */
  abstract?: string;
  /** L1 核心信息概览 */
  overview?: string;
  /** 是否需要加载完整内容（当摘要不足以判断时） */
  load_full_content?: boolean;
}

const DEFAULT_OPTIONS: RetrievalOptions = {
  vectorWeight: 0.7,
  keywordWeight: 0.3,
  limit: 10,
  minScore: 0.5,
  useBM25: true,
  useLayer3: true,
  useLayer1: true,
  include_abstract: true,
  include_overview: true
};

export class HybridRetrieval {
  private bm25Layer1: BM25Retriever | null = null;
  private queryRewriter: QueryRewriter;
  private bm25Config?: any;
  /** 最近一次检索实际使用的查询向量（上层重排复用它，一次检索只 embed 一次） */
  private lastQueryEmbedding: number[] = [];

  // L2 关键词索引缓存。
  // 为什么不用 LanceDB 原生 FTS：默认分词器不切中文，整段中文变成一个 token，
  // 实测「网关」库里有 82 行、FTS 召回 0 条（多数词召回率 0-6%）。
  // 改用与 L1 相同的中文 bigram BM25，缓存 60 秒。
  private layer2Bm25: BM25Retriever | null = null;
  private layer2Bm25At = 0;
  private readonly LAYER2_CACHE_TTL_MS = 60000;

  // L1 缓存
  private layer1Cache: {
    sections: Array<{
      id: string;
      content: string;
      score: number;
      tags: string[];
      createdAt: number;
      updatedAt: number;
    }>;
    md5: string;
    timestamp: number;
  } | null = null;
  private readonly LAYER1_CACHE_TTL_MS = 5000;

  constructor(
    private memoryStore: any /* MemoryStore */,           // MemoryStore (Layer 2)
    private archiveStore: ArchiveStore,  // ArchiveStore (Layer 3)
    private embeddingService: any /* EmbeddingService */,      // EmbeddingService
    private memoryMDStore: MemoryMDStore, // MemoryMDStore (Layer 1)
    private fragmentStore: any /* FragmentStore */ = null,   // FragmentStore (Layer 4, 兜底用)
    bm25Config?: any                    // L1 BM25 配置
  ) {
    if (bm25Config !== undefined) {
      this.bm25Layer1 = new BM25Retriever(bm25Config);
    }
    this.bm25Config = bm25Config;
    this.queryRewriter = new QueryRewriter();
  }

  /**
   * 统一检索入口
   * Layer 1 + Layer 2 + Layer 3：主力检索
   * Layer 4：兜底检索（当主力结果不足时）
   */
  async retrieve(query: string, options: RetrievalOptions = {}): Promise<MemoryWithSummary[]> {
    const opts = { ...DEFAULT_OPTIONS, ...options };

    // Step 1: Query Rewriting — 改写自然语言查询为精确关键词
    const rewritten = this.queryRewriter.rewrite(query);
    if (rewritten.strategies.length > 0) {
      console.log(`[QueryRewriter] 改写策略: ${rewritten.strategies.join(', ')}`);
    }

    // Step 2: 用改写后的 query 做 embedding（更精确的向量）
    // embedding 服务抖动不该让整次检索失败：失败则退化为纯关键词检索
    let queryEmbedding: number[];
    let hasQueryEmbedding = true;
    try {
      queryEmbedding = await this.embeddingService.embed(rewritten.semantic || rewritten.rewritten);
    } catch (error) {
      console.warn(`[HybridRetrieval] embedding 失败，退化为纯关键词检索: ${(error as Error).message}`);
      queryEmbedding = new Array(1024).fill(0);
      hasQueryEmbedding = false;
    }
    // 零向量不是有效查询向量：不能交给下游 MMR/重排（对零向量 cosine 恒为 0，排序会退化成纯多样性）
    this.lastQueryEmbedding = hasQueryEmbedding ? queryEmbedding : [];

    const mainResults = await this.searchMainLayers(rewritten.rewritten, queryEmbedding, opts);

    // 按类型过滤时 L4 兜底不能参与：碎片没有 type 字段，混进来就是错类型的结果
    const typeFilter = this.typeFilterOf(opts);
    let fallbackResults: MemoryWithSummary[] = [];
    // 精确标识符兜底：用户直接打出哈希 / IP / 路径 / 版本号时，这些串在 L4 原文里是逐字存在的，
    // 向量检索却常被整段对话稀释掉。这条路不看相似度，直接按子串找。
    let exactResults: MemoryWithSummary[] = [];
    if (this.fragmentStore && !typeFilter) {
      const exactTokens = this.extractExactTokens(rewritten.semantic || query);
      if (exactTokens.length > 0) {
        exactResults = await this.searchLayer4ExactTokens(exactTokens, Math.min(5, opts.limit!));
      }
    }
    // 只在主力结果不足时兜底：否则每次查询都多两次 L4 全表扫描，
    // 且 L4 原始碎片的分数会和精选记忆混在同一尺度里排序。
    // 可用 opts.l4Fallback 强制 always / off 来做对照实验。
    const fallbackMode = opts.l4Fallback ?? "auto";
    const wantFallback =
      fallbackMode === "always" ||
      (fallbackMode === "auto" && mainResults.length < opts.limit!);
    if (this.fragmentStore && !typeFilter && wantFallback) {
      const quota = Math.max(1, opts.limit! - mainResults.length);
      fallbackResults = await this.searchLayer4Fallback(rewritten.rewritten, queryEmbedding, quota);
    }

    const merged = this.mergeWithFallback(mainResults, [...exactResults, ...fallbackResults]);
    const boosted = this.boostL4Results(merged, rewritten.rewritten, queryEmbedding);
    const reranked = this.mmrRerank(boosted, queryEmbedding, opts.limit!, opts.mmrLambda ?? 0.5);

    // Step 3: 添加 L0/L1 摘要（如果配置了包含）
    if (opts.include_abstract || opts.include_overview) {
      return reranked.map(m => ({
        ...m,
        abstract: opts.include_abstract ? m.abstract : undefined,
        overview: opts.include_overview ? m.overview : undefined,
        load_full_content: false // 默认不需要加载完整内容
      }));
    }

    return reranked;
  }

  /**
   * 最近一次检索实际使用的查询向量（没有则 null）
   * system 层重排直接复用它，避免同一次检索重复调用 embedding 服务。
   */
  getLastQueryEmbedding(): number[] | null {
    return this.lastQueryEmbedding.length > 0 ? this.lastQueryEmbedding : null;
  }

  /**
   * 加载完整记忆内容（按需）
   */
  async loadFullContent(memoryId: string): Promise<Memory | null> {
    return this.memoryStore.getById(memoryId);
  }

  /**
   * 归一化 target_type：'all'/未指定 → null
   */
  private typeFilterOf(opts: RetrievalOptions): string | null {
    return opts.target_type && opts.target_type !== 'all' ? opts.target_type : null;
  }

  /**
   * 主力检索：Layer 1 + Layer 2 + Layer 3
   */
  private async searchMainLayers(
    query: string,
    queryEmbedding: number[],
    opts: RetrievalOptions
  ): Promise<Memory[]> {
    const layer2and3 = await this.searchLayer2And3(query, queryEmbedding, opts);

    let layer1Results: Memory[] = [];
    // L1 段落（MEMORY.md）没有 type 字段，按类型过滤时只能跳过，否则会把错类型的结果混进来
    if (opts.useLayer1 && this.bm25Layer1 && !this.typeFilterOf(opts)) {
      layer1Results = await this.searchLayer1(query, opts.limit!);
    }

    return this.mergeAllResults(layer2and3, layer1Results, opts);
  }

  /**
   * Layer 4 兜底检索
   */
  private async searchLayer4Fallback(
    query: string,
    queryEmbedding: number[],
    limit: number
  ): Promise<Memory[]> {
    if (!this.fragmentStore) {
      return [];
    }

    try {
      // 有向量时走向量+FTS 混合；embedding 不可用时退化为纯关键词，避免全 0 向量污染排序
      const hasVector = queryEmbedding.some(v => v !== 0);
      const results = hasVector
        ? await this.fragmentStore.searchHybrid(queryEmbedding, query, limit)
        : await this.fragmentStore.searchByKeywords(
            query.split(/[\s|]+/).filter((k: string) => k.length > 1),
            limit
          );

      // combinedScore 范围 0.5-1.0，代表向量(70%)+FTS(30%)的真实混合相关性
      // MMR 直接用它作为 relevance 信号，不再用 boost 公式绕弯
      return results.map((r: any) => ({
        id: r.id,
        content: r.content,
        embedding: r.embedding,
        score: r.combinedScore ?? 0.5,
        tags: [],
        createdAt: r.timestamp,
        updatedAt: r.timestamp,
        sourceFragments: [],
        layer: 4,
        agent: r.agent ?? "unknown",
        // 带上来源角色：system.promoteFragmentFromLayer4 靠它跳过纯 USER 碎片
        // （半句对话单独摘必然产出「用户请求 X」空壳，实测踩过）
        from: r.from ?? "",
        // 带上失败标记：system.promoteFragmentFromLayer4 用它跳过已知提炼失败的碎片
        isFailed: (r as any).isFailed ?? (r as any).is_failed ?? false
      }));
    } catch (error) {
      console.error("[HybridRetrieval] Layer 4 fallback failed:", error);
      return [];
    }
  }

  /**
   * 从查询里挑出「逐字可匹配」的标识符：哈希、IP、路径、版本号、命令名。
   *
   * 只认同时满足「长度 >= 4」和「带数字或分隔符」的英文/数字串：
   * 普通英文单词（OpenClaw、Puppeteer）交给正常的混合检索，这里不掺和。
   */
  private extractExactTokens(query: string): string[] {
    const raw = query.match(/[A-Za-z0-9][A-Za-z0-9._:\/?=+@-]*/g) ?? [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const t of raw) {
      const token = t.replace(/[.:/?=+@_-]+$/, "");
      if (token.length < 4) continue;
      if (!/[0-9]/.test(token) && !/[._:\/?=+@-]/.test(token)) continue;
      const key = token.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(token);
      // 路径再补一个末段：原文里常只写了项目名（hindsight），没有整条路径
      if (token.includes("/")) {
        const leaf = token.split("/").filter(Boolean).pop() ?? "";
        if (leaf.length >= 4 && !seen.has(leaf.toLowerCase())) {
          seen.add(leaf.toLowerCase());
          out.push(leaf);
        }
      }
      if (out.length >= 5) break;
    }
    return out;
  }

  /**
   * 在 L4 原文里按精确子串找（不走向量）
   */
  private async searchLayer4ExactTokens(tokens: string[], limit: number): Promise<Memory[]> {
    try {
      const fragments = await this.fragmentStore.searchByKeywords(tokens, limit);
      if (process.env.DEBUG_EXACT) console.log('[exact]', tokens, '->', fragments.length);
      return fragments.map((f: any) => ({
        id: f.id,
        content: f.content,
        embedding: f.embedding ?? [],
        score: 1,
        tags: f.tags ?? [],
        createdAt: f.timestamp,
        updatedAt: f.timestamp,
        sourceFragments: [],
        layer: 4,
        agent: f.agent ?? "unknown",
        from: f.from ?? "",
        isFailed: f.isFailed ?? false,
        exactMatch: true
      }));
    } catch (error) {
      console.warn(`[HybridRetrieval] L4 exact-token search failed: ${(error as Error).message}`);
      return [];
    }
  }

  private mergeWithFallback(mainResults: Memory[], fallbackResults: Memory[]): Memory[] {
    const seen = new Set<string>();
    const merged: Memory[] = [];

    for (const m of mainResults) {
      if (!seen.has(m.id)) {
        seen.add(m.id);
        merged.push(m);
      }
    }

    for (const m of fallbackResults) {
      if (!seen.has(m.id)) {
        seen.add(m.id);
        merged.push(m);
      }
    }

    return merged;
  }

  /**
   * Layer 2 + Layer 3 统一检索（向量 + LanceDB FTS）
   *
   * 向量检索：MemoryStore.search() + ArchiveStore.search() 使用 LanceDB ANN
   * FTS 检索：直接用 LanceDB search(query, 'fts', ['content'])
   * 不走全量加载，不涉及 JS BM25
   */
  private async searchLayer2And3(
    query: string,
    queryEmbedding: number[],
    opts: RetrievalOptions
  ): Promise<Array<Memory & { vectorScore: number; bm25Score: number; layer: number }>> {
    const results: Array<Memory & { vectorScore: number; bm25Score: number; layer: number }> = [];

    // 向量可用性：embedding 服务失败时会传全 0 向量，此时只走 FTS
    const hasVector = queryEmbedding.some(v => v !== 0);

    // 按类型过滤时放宽候选池：稀有类型在 limit*2 里可能一条都没有，
    // 过滤后返回空集，而库里其实还有该类型的记忆。
    const typeFilter = opts.target_type && opts.target_type !== 'all' ? opts.target_type : null;
    const candidateFactor = typeFilter ? 10 : 2;

    // === Layer 2 向量检索 ===
    const layer2Vector = hasVector ? await this.memoryStore.search(queryEmbedding, opts.limit! * candidateFactor) : [];

    // 按类型过滤（如果在选项中指定了 target_type）
    const filteredByType = typeFilter
      ? layer2Vector.filter((m: Memory) => m.type === typeFilter)
      : layer2Vector;

    const layer2Ids = new Set<string>();

    for (let i = 0; i < filteredByType.length; i++) {
      const m = filteredByType[i];
      layer2Ids.add(m.id);
      results.push({
        ...m,
        // 真实余弦相似度，而不是按名次编的 1 - i/n：
        // 名次分数和「有多像」无关，会让 MMR/阈值/跨层合并全按错误的分数算
        vectorScore: this.cosineSimilarity(queryEmbedding, m.embedding ?? []),
        bm25Score: 0,
        layer: 2
      });
    }

    // === Layer 2 FTS 检索（LanceDB 原生，不走全量加载） ===
    if (opts.useBM25) {
      const layer2Fts = await this.keywordSearchLayer2(query, opts.limit! * candidateFactor);

      // FTS 结果也按类型过滤
      const filteredFts = typeFilter
        ? layer2Fts.filter((m: Memory) => m.type === typeFilter)
        : layer2Fts;

      for (const m of filteredFts) {
        if (layer2Ids.has(m.id)) {
          const existing = results.find(r => r.id === m.id);
          if (existing) {
            existing.bm25Score = m.bm25Score;
          }
        } else {
          layer2Ids.add(m.id);
          results.push({
            ...m,
            vectorScore: 0,
            bm25Score: m.bm25Score,
            layer: 2
          });
        }
      }
    }

    // === Layer 3 检索（向量 + FTS，ArchiveStore.search 已封装） ===
    // 归档表里没有 type 字段，按类型过滤时不检索 L3（宁可少召回，也不返回错类型）
    if (opts.useLayer3 && !this.typeFilterOf(opts)) {
      const layer3Results = await this.archiveStore.search(
        queryEmbedding,
        query,
        opts.limit! * 2
      );

      for (const archive of layer3Results) {
        if (!layer2Ids.has(archive.id)) {
          results.push({
            id: archive.id,
            content: archive.content,
            embedding: archive.embedding,
            score: archive.score,
            tags: [],
            createdAt: archive.demotedAt,
            updatedAt: archive.lastReferenced,
            sourceFragments: archive.sourceFragments,
            vectorScore: archive.vectorScore,
            bm25Score: archive.bm25Score,
            layer: 3
          });
          layer2Ids.add(archive.id);
        }
      }
    }

    // 合并分数
    const vw = opts.vectorWeight ?? 0.7;
    const kw = opts.keywordWeight ?? 0.3;
    const minScore = opts.minScore ?? 0.5;

    if ((opts.fusionMode ?? "weighted") === "rrf") {
      // RRF（倒数名次融合）：只看两条检索各自的名次，不看分数绝对值，
      // 避免「向量名次分」和「BM25 相对分」量纲不同导致加权和失真。
      const K = 60;
      const rrf = new Map<string, number>();
      const byVec = [...results].filter(r => r.vectorScore > 0).sort((a, b) => b.vectorScore - a.vectorScore);
      const byBm = [...results].filter(r => r.bm25Score > 0).sort((a, b) => b.bm25Score - a.bm25Score);
      byVec.forEach((r, i) => rrf.set(r.id, (rrf.get(r.id) ?? 0) + 1 / (K + i + 1)));
      byBm.forEach((r, i) => rrf.set(r.id, (rrf.get(r.id) ?? 0) + 1 / (K + i + 1)));
      const maxRrf = 2 / (K + 1); // 两条列表都排第一时的上限，用于归一到 0-1
      return results
        .filter(r => rrf.has(r.id))
        .map(r => ({ ...r, combinedScore: (rrf.get(r.id) ?? 0) / maxRrf }))
        .sort((a, b) => b.combinedScore - a.combinedScore)
        .slice(0, opts.limit! * 2);
    }

    return results
      .map(r => ({
        ...r,
        combinedScore: r.vectorScore * vw + r.bm25Score * kw
      }))
      // 纯关键词命中（无向量分）的 combinedScore 最多只有 0.3，不能拿向量口径的阈值去卡它：
      // FTS 自身已经按相关度排过序并只取 2L 条，这里放行，最终仍由排序和 MMR 收口。
      .filter(r => r.combinedScore >= minScore || (r.vectorScore === 0 && r.bm25Score > 0))
      .sort((a, b) => b.combinedScore - a.combinedScore)
      .slice(0, opts.limit! * 2);
  }

  /**
   * Layer 2 关键词检索（进程内 BM25，中文 bigram 分词）
   *
   * 不用 LanceDB 原生 FTS：它的默认分词器不切中文，整段中文变成一个 token，
   * 实测「网关」库里有 82 行、FTS 召回 0 条（多数词召回率 0-6%）。
   */
  private async keywordSearchLayer2(query: string, limit: number): Promise<Array<Memory & { bm25Score: number }>> {
    if (!query.trim()) {
      return [];
    }

    try {
      const bm25 = await this.getLayer2Bm25();
      const hits = bm25.search(query, limit);
      if (hits.length === 0) {
        return [];
      }

      // 归一化：以本次最高分为 1，保留相对大小
      const maxScore = hits[0].score || 1;

      // 只回表取命中的这几行（不要把整个 L2 连 embedding 拉进内存）
      const idList = hits.map(h => `'${escapeString(h.id)}'`).join(",");
      const table = await this.memoryStore.getTable();
      const rows = await table.query().where(`id IN (${idList})`).toArray();
      const byId = new Map<string, any>(rows.map((r: any) => [r.id, r]));

      return hits.flatMap(h => {
        const r = byId.get(h.id);
        if (!r) return [];
        if (Number(r.invalidAt ?? 0)) return []; // 失效记忆不召回
        return [{
          id: r.id,
          content: r.content,
          embedding: parseEmbedding(r.embedding),
          score: r.score || 5,
          tags: parseTags(r.tags),
          createdAt: Number(r.createdAt) || Date.now(),
          updatedAt: Number(r.updatedAt) || Date.now(),
          sourceFragments: parseSourceFragments(r.sourceFragments),
          type: r.type ?? "memory",
          bm25Score: maxScore > 0 ? h.score / maxScore : 0
        } as Memory & { bm25Score: number }];
      });
    } catch (error) {
      console.warn(`[HybridRetrieval] Layer 2 keyword search failed: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * L2 写入后调用：下次关键词检索直接重建索引，不用干等 60 秒 TTL。
   * 跨进程写入（cron 做梦子进程）仍然只能靠 TTL 兜住。
   */
  invalidateLayer2Index(): void {
    this.layer2Bm25 = null;
    this.layer2Bm25At = 0;
  }

  /**
   * L2 的 BM25 索引（缓存 60 秒）。
   * 只索引 id + content，避免把 1024 维 embedding 全量拉进内存。
   */
  private async getLayer2Bm25(): Promise<BM25Retriever> {
    const now = Date.now();
    if (this.layer2Bm25 && now - this.layer2Bm25At < this.LAYER2_CACHE_TTL_MS) {
      return this.layer2Bm25;
    }

    const table = await this.memoryStore.getTable();
    const rows = await table.query().select(["id", "content"]).toArray();

    const bm25 = new BM25Retriever(this.bm25Config ?? {});
    for (const r of rows) {
      bm25.addDocument(String(r.id), String(r.content ?? ""));
    }

    this.layer2Bm25 = bm25;
    this.layer2Bm25At = now;
    return bm25;
  }

  /**
   * Layer 1 BM25 检索（文件级，最多 100 条）
   */
  private async searchLayer1(query: string, limit: number): Promise<Memory[]> {
    if (!this.bm25Layer1) {
      return [];
    }

    const markdown = await this.memoryMDStore.getMarkdownContent();
    const md5 = crypto.createHash('md5').update(markdown).digest('hex');

    const now = Date.now();
    const cacheValid = this.layer1Cache &&
                       this.layer1Cache.md5 === md5 &&
                       (now - this.layer1Cache.timestamp) < this.LAYER1_CACHE_TTL_MS;

    if (!cacheValid) {
      if (this.layer1Cache && this.layer1Cache.md5 === md5) {
        // 内容没变、只是过了 5 秒 TTL：刷新时间戳即可，不必解析+重建 BM25
        this.layer1Cache.timestamp = now;
      } else {
        const sections = this.parseMemoryMarkdownSections(markdown);
        this.layer1Cache = { sections, md5, timestamp: now };
        this.bm25Layer1.clear();
        for (const section of sections) {
          this.bm25Layer1.addDocument(section.id, section.content);
        }
      }
    }

    const cache = this.layer1Cache!;
    const bm25Results = this.bm25Layer1.search(query, limit);
    const idToSection = new Map(cache.sections.map(s => [s.id, s]));

    return bm25Results
      .map(r => {
        const section = idToSection.get(r.id);
        if (!section) return null;
        const memory: Memory = {
          id: section.id,
          content: section.content,
          embedding: new Array(1024).fill(0) as number[],
          score: section.score,
          tags: section.tags || [],
          createdAt: section.createdAt,
          updatedAt: section.updatedAt,
          sourceFragments: [],
          // 必须带层标记：下游靠 layer === 1 区分 L1 段落和碎片 id
          // （否则 MEMORY.md 的段落 id 会被当成碎片 id 写进召回信号表）
          layer: 1,
        };
        return memory;
      })
      .filter((m): m is Memory => m !== null);
  }

  /**
   * 解析 MEMORY.md 内容为记忆段落
   */
  private parseMemoryMarkdownSections(markdown: string): Array<{
    id: string;
    content: string;
    score: number;
    tags: string[];
    createdAt: number;
    updatedAt: number;
  }> {
    const sections: Array<{
      id: string;
      content: string;
      score: number;
      tags: string[];
      createdAt: number;
      updatedAt: number;
    }> = [];

    const lines = markdown.split("\n");
    let currentSection: Partial<{
      id: string;
      content: string[];
      score: number;
      tags: string[];
      createdAt: number;
      updatedAt: number;
    }> | null = null;

    for (const line of lines) {
      const memoryMatch = line.match(/^## 🧠 记忆：(.+)$/);
      if (memoryMatch) {
        if (currentSection && currentSection.id && currentSection.content) {
          sections.push({
            id: currentSection.id,
            content: currentSection.content.join("\n").trim(),
            score: currentSection.score || 5,
            tags: currentSection.tags || [],
            createdAt: currentSection.createdAt || Date.now(),
            updatedAt: currentSection.updatedAt || Date.now()
          });
        }

        currentSection = {
          id: memoryMatch[1].trim(),
          content: [],
          score: 5,
          tags: [],
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        continue;
      }

      if (currentSection) {
        const scoreMatch = line.match(/^\*\*评分\*\*:\s*(\d+)/);
        if (scoreMatch) {
          currentSection.score = parseInt(scoreMatch[1]);
          continue;
        }

        const tagsMatch = line.match(/^\*\*标签\*\*:\s*(.+)$/);
        if (tagsMatch) {
          currentSection.tags = tagsMatch[1].split(",").map((t: string) => t.trim());
          continue;
        }

        if (!line.startsWith("**") && line.trim() !== "" && !line.startsWith("#") && !line.startsWith(">") && !line.startsWith("-") && !line.startsWith("---")) {
          currentSection.content!.push(line);
        }
      }
    }

    if (currentSection && currentSection.id && currentSection.content) {
      sections.push({
        id: currentSection.id,
        content: currentSection.content.join("\n").trim(),
        score: currentSection.score || 5,
        tags: currentSection.tags || [],
        createdAt: currentSection.createdAt || Date.now(),
        updatedAt: currentSection.updatedAt || Date.now()
      });
    }

    return sections;
  }

  private mergeAllResults(
    layer2and3: Array<Memory & { vectorScore: number; bm25Score: number; layer: number }>,
    layer1Results: Memory[],
    opts: RetrievalOptions
  ): Memory[] {
    const seen = new Set<string>();
    const merged: Memory[] = [];

    for (const r of layer2and3) {
      if (!seen.has(r.id)) {
        seen.add(r.id);
        merged.push(r);
      }
    }

    for (const m of layer1Results) {
      if (!seen.has(m.id)) {
        seen.add(m.id);
        merged.push(m);
      }
    }

    return merged;
  }

  /**
   * 对 L4 兜底结果做关键词匹配 boost
   * 只调分数（上限 1），不动 embedding：替换成 queryEmbedding 会让所有 L4 结果彼此
   * 相似度恒为 1，MMR 的多样性完全失效，还会把低分碎片抬到前排。
   */
  private boostL4Results(results: Memory[], query: string, queryEmbedding: number[]): Memory[] {
    const keywords = query.toLowerCase().split(/[\s|]+/).filter(k => k.length > 1);
    if (keywords.length === 0) {
      return results;
    }

    return results.map(m => {
      if (m.layer === 4) {
        const hitRatio = keywords.filter(k => (m.content || "").toLowerCase().includes(k)).length / keywords.length;
        return {
          ...m,
          score: Math.min(1, (m.score || 0) + hitRatio)
        };
      }
      return m;
    });
  }

  /**
   * MMR 多样性重排序
   */
  private mmrRerank(results: Memory[], queryEmbedding: number[], limit: number, lambda: number = 0.5): Memory[] {
    if (results.length <= limit) {
      return results;
    }

    const selected: Memory[] = [];
    const remaining = [...results];

    while (selected.length < limit && remaining.length > 0) {
      let bestScore = -Infinity;
      let bestIndex = 0;

      for (let i = 0; i < remaining.length; i++) {
        const m = remaining[i];

        let relevance = 0;
        // 精确标识符命中的 L4 原文：子串逐字匹配比任何相似度都硬，直接给满分
        if ((m as any).exactMatch) {
          relevance = 1;
        }
        // 融合分（向量+关键词）比单一 cosine 更能代表相关性，有就优先用
        const combined = (m as any).combinedScore;
        if (!(m as any).exactMatch) {
          if (typeof combined === 'number') {
            relevance = combined;
          } else if (m.embedding && m.embedding.length > 0) {
            relevance = this.cosineSimilarity(queryEmbedding, m.embedding);
          }
        }
        // L1 段落没有向量（全 0），用 BM25 分做兜底（分数上限约 10）
        if (relevance === 0 && m.layer === 1 && typeof m.score === 'number') {
          relevance = Math.min(1, m.score / 10);
        }
        // L4: combinedScore 范围约 0.5-1.0（sigmoid 归一化后的 BM25 + 标准化向量分）
        // 用 combinedScore 直接作为 relevance，0.5 以下说明 FTS 和向量都没命中
        if (m.layer === 4 && typeof m.score === 'number') {
          const combinedScore = m.score;
          if (combinedScore >= 0.5) {
            relevance = combinedScore; // 0.5~1.0
          } else {
            relevance = 0.3; // 分数低于 0.5 的降权
          }
        }

        let diversity = 1;
        // 零向量不是有效向量：cosine 恒 0，会让重复内容拿到最大多样性加成
        const mHasVec = !!m.embedding && m.embedding.some(v => v !== 0);
        if (selected.length > 0 && mHasVec) {
          const similarities = selected
            .filter(s => s.embedding && s.embedding.some(v => v !== 0))
            .map(s => this.cosineSimilarity(m.embedding!, s.embedding!));
          if (similarities.length > 0) {
            diversity = 1 - Math.max(...similarities);
          }
        }

        const mmrScore = lambda * relevance + (1 - lambda) * diversity;

        if (mmrScore > bestScore) {
          bestScore = mmrScore;
          bestIndex = i;
        }
      }

      selected.push(remaining[bestIndex]);
      remaining.splice(bestIndex, 1);
    }

    return selected;
  }

  private cosineSimilarity(a: number[], b: number[]): number {
    if (a.length !== b.length || a.length === 0) return 0;

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }

    normA = Math.sqrt(normA);
    normB = Math.sqrt(normB);

    if (normA === 0 || normB === 0) return 0;
    return dotProduct / (normA * normB);
  }

  /**
   * 获取 MemoryStore 的 LanceDB 表引用（ftsSearchLayer2 需要）
   */
  async syncBM25Index(): Promise<void> {
    // L2 FTS 索引是 LanceDB 自动维护的（建表时已建 FTS 索引），无需手动同步
    // L1 BM25 索引每次检索会自动检查缓存
    console.log("[HybridRetrieval] syncBM25Index: L2 FTS is managed by LanceDB, no-op");
  }

  isBM25Synced(): boolean {
    return true;
  }
}
