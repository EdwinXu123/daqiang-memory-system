/**
 * 精选记忆管理 - Layer 2
 *
 * 特点：
 * - 存储精选后的记忆
 * - 包含评分和向量
 * - 可检索、可更新、可删除
 * - 与 Layer 1 (MemoryMDStore) 同步
 */

import type { LanceDBClient } from "./lancedb";
import type { Memory, AddMemoryOptions } from "./memory";
import { MemoryMDStore } from "./memory-md";
import { escapeString, parseEmbedding, parseTags, parseSourceFragments } from "./db-utils";
import { SafetyModule } from "../utils/safety";

const safety = new SafetyModule();

/**
 * 语义查重默认阈值（cosine 相似度）。
 * 实测依据见 MemoryStore.findSemanticDuplicate 注释：真重复 ≥0.927、不同事实 ≤0.773。
 * 取 0.92 是「宁可漏杀不可误杀」——误杀会真丢信息，漏杀只是多一条冗余。
 */
const DEFAULT_SEMANTIC_DEDUP_THRESHOLD = 0.92;

export class MemoryStore {
  private memoryMDStore: MemoryMDStore | null = null;

  constructor(
    private db: LanceDBClient,
    private options: { maxLines?: number; maxTokens?: number } = {}
  ) {}

  /**
   * 设置 Layer 1 引用（用于缓存同步）
   */
  setMemoryMDStore(store: MemoryMDStore): void {
    this.memoryMDStore = store;
  }

  /**
   * 同步到 Layer 1
   */
  async syncToLayer1(): Promise<void> {
    if (this.memoryMDStore) {
      await this.memoryMDStore.syncFromLayer2();
    }
  }

  /**
   * 转义 SQL 字符串
   */
  private escapeString = escapeString;

  /**
   * 语义查重：在全库 L2 里找与给定 embedding 最相似的一条。
   *
   * 为什么必须做：`deduplicateMemories`（cosine>0.85）只在单个批次内部生效，
   * 跨批次的「同一件事换个说法」谁也拦不住。实测 L2 920 条里 179 条（19.5%）
   * 是这种跨批冗余 —— 飞书格式相关攒了 40 条变体、越南出差 15 条。
   *
   * 阈值实测依据（2026-10-25，bge-m3 1024 维）：
   *   真重复对：0.9717 / 0.9374 / 0.9361 / 0.9270（最低 0.8598）
   *   不同事实：0.7734（越南 vs 深圳）/ 0.7170 / 0.6726
   *   取 0.92 拦住最确定的重复，同时不误伤 deepseek 巡检那种
   *   「不同日期同类记录」(0.9109) —— 那类该改任务本身，不靠查重拦。
   */
  private async findSemanticDuplicate(
    embedding: number[],
    threshold: number
  ): Promise<{ id: string; sim: number } | null> {
    if (threshold <= 0) return null;

    let qNorm = 0;
    for (let k = 0; k < embedding.length; k++) qNorm += embedding[k] * embedding[k];
    if (qNorm === 0) return null;
    qNorm = Math.sqrt(qNorm);

    const table = await this.db.getMemoryTable();
    const rows = await table.query().toArray();

    let best: { id: string; sim: number } | null = null;
    for (const r of rows) {
      const e = this.parseEmbedding(r.embedding);
      if (!e || e.length !== embedding.length) continue;
      let dot = 0, nNorm = 0;
      for (let k = 0; k < e.length; k++) {
        dot += embedding[k] * e[k];
        nNorm += e[k] * e[k];
      }
      if (nNorm === 0) continue;
      const sim = dot / (qNorm * Math.sqrt(nNorm));
      if (!best || sim > best.sim) best = { id: String(r.id), sim };
    }
    return best && best.sim >= threshold ? best : null;
  }

  async add(options: AddMemoryOptions & { type?: 'memory' | 'resource' | 'skill' }): Promise<string> {
    const id = crypto.randomUUID();
    const now = Date.now();

    // 安全脱敏
    const sanitizedContent = safety.sanitizeContent(options.content).value;
    if (sanitizedContent !== options.content) {
      console.log(`[MemoryStore] content sanitized before save`);
    }

    // 语义查重（2026-10-25）：跨批次的重复只有这道能拦住
    // 现有两道防线都漏：deduplicateMemories 只在单个批次内部生效；
    // isDuplicateContent 只能抓「字面完全相同 / 一方包含另一方」。
    // 实测 L2 里 19.5% 是重复（飞书格式同一件事攒了 40 条变体、越南出差 15 条）。
    // 命中就返回已有 id，不重复写入 —— 返回类型不变，调用方零改动。
    const dedupEmbedding = options.embedding || [];
    if (
      !options.skipSemanticDedup &&
      dedupEmbedding.length > 0 &&
      dedupEmbedding.some(v => v !== 0)
    ) {
      const dup = await this.findSemanticDuplicate(
        dedupEmbedding,
        options.semanticDedupThreshold ?? DEFAULT_SEMANTIC_DEDUP_THRESHOLD
      );
      if (dup) {
        console.log(
          `[MemoryStore] 语义重复，跳过写入(sim=${dup.sim.toFixed(3)}): ` +
          `"${sanitizedContent.substring(0, 40)}" ≈ 已有 ${dup.id}`
        );
        return dup.id;
      }
    }

    // 确保所有字段都有值（包括 nullable 字段）
    const memory: any = {
      id,
      content: sanitizedContent,
      embedding: options.embedding || new Array(1024).fill(0),
      score: options.score,
      tags: options.tags?.length ? options.tags : [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sourceFragments: options.sourceFragments?.length ? options.sourceFragments : [],
      type: options.type || 'memory',
      abstract: options.abstract || '',
      overview: options.overview || '',
      isPermanent: options.isPermanent ?? false,
    };

    const table = await this.db.getMemoryTable();

    // 检查表是否为空，如果是则先初始化 schema
    const sample = await table.query().limit(1).toArray();
    if (sample.length === 0) {
      // 空表，直接添加第一行来初始化 schema
      await table.add([memory]);
      return id;
    }

    // 非空表，需要确保 schema 兼容
    const sampleRow = sample[0];
    if (!('type' in sampleRow)) {
      // 旧 schema，需要迁移
      console.log(`[MemoryStore] Migrating memory table to add type/abstract/overview fields`);
      await this._migrateTable(table);
    }

    // 添加数据（使用 makeArrowTable 确保类型正确）
    const { makeArrowTable } = require('@lancedb/lancedb');

    // 尝试获取 schema
    let currentSchema: any;
    try {
      currentSchema = await table.schema;
    } catch (e) {
      currentSchema = null;
    }

    if (currentSchema && currentSchema.fields && currentSchema.fields.length > 0) {
      // 表已有 schema，使用它
      const arrowRow = makeArrowTable([memory], { schema: currentSchema });
      await table.add(arrowRow);
    } else {
      // 空表或无 schema，直接添加（自动推断）
      await table.add([memory]);
    }
    return id;
  }

  /**
   * 迁移旧表添加新字段
   */
  private async _migrateTable(table: any): Promise<void> {
    const { connect } = require('@lancedb/lancedb');
    const dbPath = this.db['config'].dbPath;

    // 读取所有数据
    const allData = await table.query().toArray();

    // 删除旧表
    await this.db.connection!.dropTable('refined_memory');

    // 创建新表（带新字段）
    const { makeArrowTable } = require('@lancedb/lancedb');
    const dummyData = [{
      id: 'init',
      content: ' ',
      embedding: new Array(1024).fill(0),
      score: 0,
      tags: ['x'],
      createdAt: BigInt(0),
      updatedAt: BigInt(0),
      sourceFragments: ['x'],
      type: '',
      abstract: '',
      overview: '',
      isPermanent: false,
    }];
    const newTable = await this.db.connection!.createTable('refined_memory', dummyData);
    await newTable.delete("id = 'init'");

    // 迁移数据
    if (allData.length > 0) {
      const migratedData = allData.map((row: any) => ({
        ...row,
        type: row.type || '',
        abstract: row.abstract || '',
        overview: row.overview || '',
        isPermanent: row.isPermanent ?? false,
      }));
      await newTable.add(migratedData);
    }

    // 更新缓存
    this.db.tableCache.set('refined_memory', newTable);
    console.log(`[MemoryStore] Migration completed: ${allData.length} records migrated`);
  }

  async addBatch(memories: (AddMemoryOptions & { type?: 'memory' | 'resource' | 'skill' })[]): Promise<string[]> {
    const now = Date.now();

    const entries = memories.map(options => ({
      id: crypto.randomUUID(),
      content: safety.sanitizeContent(options.content).value,
      embedding: options.embedding || new Array(1024).fill(0),
      score: options.score,
      tags: options.tags ?? [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sourceFragments: options.sourceFragments ?? [],
      type: options.type ?? 'memory',
      abstract: options.abstract || undefined,
      overview: options.overview || undefined,
      isPermanent: options.isPermanent ?? false,
    }));

    if (entries.length > 0) {
      await (await this.db.getMemoryTable() as any).add(entries);
    }

    return entries.map(e => e.id);
  }

  /**
   * 向量检索 - 使用 LanceDB 原生 vectorSearch 索引，不再全量加载
   */
  async search(queryEmbedding: number[], limit: number = 10): Promise<Memory[]> {
    const table = await this.db.getMemoryTable();
    
    const results = await ((table as any)).vectorSearch(queryEmbedding).limit(limit).toArray();
    
    return this.parseMemories(results);
  }

  async getAll(): Promise<Memory[]> {
    const table = await this.db.getMemoryTable();
    const results = await ((table as any)).query().where('true').toArray(); // 取消 10000 截断，避免 BM25/修剪仅基于部分 Layer2 数据
    return this.parseMemories(results);
  }

  async getById(id: string): Promise<Memory | null> {
    const table = await this.db.getMemoryTable();
    const safeId = this.escapeString(id);
    const results = await ((table as any)).query().where(`id = '${safeId}'`).toArray();
    const memories = this.parseMemories(results);
    return memories.length > 0 ? memories[0] : null;
  }

  async update(memory: Memory): Promise<void> {
    const table = await this.db.getMemoryTable();
    memory.updatedAt = Date.now();
    const safeId = this.escapeString(memory.id);
    await table.update({
      where: `id = '${safeId}'`,
      values: memory
    } as any);
  }

  async delete(id: string): Promise<void> {
    const table = await this.db.getMemoryTable();
    const safeId = this.escapeString(id);
    await table.delete(`id = '${safeId}'`);
  }

  /**
   * 钉住 / 取消钉住一条记忆（永久记忆不参与降级、清理）。
   *
   * 只更新标量字段：LanceDB 的 update() 不支持数组列（见 memory-system-architecture 踩坑记录），
   * 所以这里绝不碰 sourceFragments / embedding。
   */
  async markPermanent(id: string, value: boolean = true): Promise<void> {
    const table = await this.db.getMemoryTable();
    const safeId = this.escapeString(id);
    await (table as any).update({
      where: `id = '${safeId}'`,
      values: { isPermanent: value, updatedAt: Date.now() },
    });
  }

  /** 列出所有永久记忆（供 CLI / 巡检用） */
  // 注意：DataFusion 会把未加引号的标识符转小写，且双引号在这套方言里被当成字符串字面量，
  // 只有反引号能引用大小写敏感的列名，否则报 No field named ispermanent / Utf8 = Boolean。
  async listPermanent(): Promise<Memory[]> {
    const table = await this.db.getMemoryTable();
    const results = await (table as any).query().where("`isPermanent` = true").toArray();
    return this.parseMemories(results);
  }

  async deleteBatch(ids: string[]): Promise<void> {
    const table = await this.db.getMemoryTable();
    for (const id of ids) {
      const safeId = this.escapeString(id);
      await table.delete(`id = '${safeId}'`);
    }
    
    // 同步到 Layer 1
    await this.syncToLayer1();
  }

  async count(): Promise<number> {
    const table = await this.db.getMemoryTable();
    return await table.countRows();
  }

  async size(): Promise<number> {
    return this.count();
  }

  async toMarkdown(): Promise<string> {
    // 同步到 Layer 1（统一使用 MemoryMDStore 的格式）
    await this.syncToLayer1();
    
    // 返回 MemoryMDStore 生成的格式（统一）
    if (!this.memoryMDStore) {
      return "# 错误：MemoryMDStore 未初始化\n";
    }
    return this.memoryMDStore.toMarkdown();
  }

  async getTopByScore(limit: number = 10): Promise<Memory[]> {
    const all = await this.getAll();
    return all
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  async getAboveScore(minScore: number): Promise<Memory[]> {
    const all = await this.getAll();
    return all.filter(m => m.score >= minScore);
  }

  private parseMemories(results: any[]): Memory[] {
    return results.map(r => ({
      id: r.id,
      content: r.content,
      embedding: this.parseEmbedding(r.embedding),
      score: Number(r.score),
      tags: this.parseTags(r.tags),
      createdAt: Number(r.createdAt),
      updatedAt: Number(r.updatedAt),
      sourceFragments: this.parseSourceFragments(r.sourceFragments),
      agent: r.agent ?? "unknown",
      type: r.type as 'memory' | 'resource' | 'skill' | undefined,
      abstract: r.abstract || undefined,
      overview: r.overview || undefined,
      isPermanent: r.isPermanent ?? false,
    }));
  }

  private parseEmbedding = parseEmbedding;
  private parseTags = parseTags;

  /**
   * 获取 LanceDB Table 引用（混合检索中 FTS 搜索用）
   */
  async getTable(): Promise<any> {
    return this.db.getMemoryTable();
  }

  private parseSourceFragments = parseSourceFragments;
}


