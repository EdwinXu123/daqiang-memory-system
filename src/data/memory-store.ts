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
import { isCoveredBy } from "../utils/content-normalize";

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
    threshold: number,
    content: string
  ): Promise<{ id: string; sim: number } | null> {
    if (threshold <= 0) return null;

    let qNorm = 0;
    for (let k = 0; k < embedding.length; k++) qNorm += embedding[k] * embedding[k];
    if (qNorm === 0) return null;
    qNorm = Math.sqrt(qNorm);

    const table = await this.db.getMemoryTable();

    // 先向量检索捞最相近的一小撮，再精确比余弦：
    // 全表扫要每条都读一遍 1024 维向量，2000 条以上每次 add() 都要等几秒。
    // 召回短名单用的距离排序与余弦排序在阈值 0.92 附近足够接近，漏掉的最多是一条冗余，不会误杀。
    let rows: any[];
    try {
      rows = await (table as any).vectorSearch(embedding).limit(20).toArray();
    } catch {
      // 空表 / 没有向量索引时检索会失败：退回全表扫，保证功能不丢
      rows = await table.query().toArray();
    }

    let best: { id: string; sim: number } | null = null;
    for (const r of rows) {
      // 已失效的记忆不能再当重复依据：否则 add() 会返回一个已经被作废的 id，新事实被静默丢弃。
      if (r.invalidAt !== null && r.invalidAt !== undefined && Number(r.invalidAt) > 0) continue;
      const e = this.parseEmbedding(r.embedding);
      if (!e || e.length !== embedding.length) continue;
      let dot = 0, nNorm = 0;
      for (let k = 0; k < e.length; k++) {
        dot += embedding[k] * e[k];
        nNorm += e[k] * e[k];
      }
      if (nNorm === 0) continue;
      const sim = dot / (qNorm * Math.sqrt(nNorm));
      if (sim < threshold) continue;
      // 第二道闸（2026-12-15 全库核验后收紧）：向量相似 ≠ 同一件事，也不等于新内容没价值。
      // 只有「新内容已被旧记忆完全覆盖」才丢弃；互补细节（新内容有独有信息）一律保留。
      if (!isCoveredBy(content, String(r.content ?? ""))) continue;
      if (!best || sim > best.sim) best = { id: String(r.id), sim };
    }
    return best;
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
        options.semanticDedupThreshold ?? DEFAULT_SEMANTIC_DEDUP_THRESHOLD,
        sanitizedContent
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
      validAt: options.validAt ?? Date.now(),
      invalidAt: options.invalidAt ?? 0,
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
      // initMemoryTable 负责加列迁移（addColumns，不重建表）；走到这里说明绕过了 init。
      // 绝不能在这里重建表：旧实现「读全量→删表→建表→写回」会因为非空约束失败而丢数据。
      console.warn('[MemoryStore] refined_memory schema 偏旧（缺 type 列），请重启服务以触发迁移');
    }

    // 添加数据（使用 makeArrowTable 确保类型正确）
    const { makeArrowTable } = require('@lancedb/lancedb');

    // 尝试获取 schema
    let currentSchema: any;
    try {
      currentSchema = await table.schema();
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

  async addBatch(memories: (AddMemoryOptions & { type?: 'memory' | 'resource' | 'skill' })[]): Promise<string[]> {
    const now = Date.now();

    // 注意：批量化跳过语义查重（0.92）与内容覆盖闸。跨批次查重依赖 add()，
    // 需要查重的场景请逐条 add()；这里只保证字段与 add() 同形，避免 Arrow 写入报错。
    const entries = memories.map(options => ({
      id: crypto.randomUUID(),
      content: safety.sanitizeContent(options.content).value,
      embedding: options.embedding || new Array(1024).fill(0),
      score: options.score,
      tags: options.tags?.length ? options.tags : [],
      createdAt: now,
      updatedAt: now,
      sourceFragments: options.sourceFragments?.length ? options.sourceFragments : [],
      type: options.type ?? 'memory',
      abstract: options.abstract || '',
      overview: options.overview || '',
      isPermanent: options.isPermanent ?? false,
      validAt: options.validAt ?? now,
      invalidAt: options.invalidAt ?? 0,
    }));

    if (entries.length > 0) {
      await (await this.db.getMemoryTable() as any).add(entries);
    }

    return entries.map(e => e.id);
  }

  /**
   * 向量检索 - 使用 LanceDB 原生 vectorSearch 索引，不再全量加载
   *
   * 默认排除已失效（invalidAt > 0）的记忆：它们是被新事实取代的旧说法，
   * 还留在 L2 只为溯源/审计，不该再被召回。需要时传 includeInvalid。
   */
  async search(queryEmbedding: number[], limit: number = 10, includeInvalid = false): Promise<Memory[]> {
    const table = await this.db.getMemoryTable();

    // 多取一些，过滤掉失效的再截断
    const fetchLimit = includeInvalid ? limit : Math.max(limit * 3, limit + 20);
    const results = await ((table as any)).vectorSearch(queryEmbedding).limit(fetchLimit).toArray();

    const parsed = this.parseMemories(results);
    const filtered = includeInvalid ? parsed : parsed.filter(m => !m.invalidAt);
    return filtered.slice(0, limit);
  }

  async getAll(): Promise<Memory[]> {
    const table = await this.db.getMemoryTable();
    const results = await ((table as any)).query().where('true').toArray(); // 取消 10000 截断，避免 BM25/修剪仅基于部分 Layer2 数据
    return this.parseMemories(results);
  }

  /** 所有 sourceFragments 的 id 平铺（只投影该列，不读 embedding） */
  async getAllSourceFragmentIds(): Promise<string[]> {
    const table = await this.db.getMemoryTable();
    const rows = await ((table as any)).query().select(["sourceFragments"]).toArray();
    return rows.flatMap((r: any) => this.parseSourceFragments(r.sourceFragments));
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
    // 只更新标量列：values 走 toSQL，Float32Array(embedding) 和数组列都会直接抛
    // "Unsupported value type"；LanceDB 的 update 本身也不支持数组列。
    // 要改 embedding 只能 delete + add（会换 id）或 mergeInsert。
    const valuesSql: Record<string, string> = {
      content: `'${this.escapeString(memory.content ?? "")}'`,
      score: String(Number(memory.score) || 0),
      type: `'${this.escapeString(memory.type ?? "")}'`,
      abstract: `'${this.escapeString(memory.abstract ?? "")}'`,
      overview: `'${this.escapeString(memory.overview ?? "")}'`,
      isPermanent: memory.isPermanent ? "true" : "false",
      validAt: String(Number(memory.validAt) || 0),
      invalidAt: String(Number(memory.invalidAt) || 0),
      updatedAt: String(memory.updatedAt),
    };
    await table.update({ where: `id = '${safeId}'`, valuesSql } as any);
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

  /**
   * 把一条记忆标成失效（被新事实取代）或恢复有效。
   *
   * 只更新标量字段，不碰 embedding / sourceFragments（LanceDB update 的硬限制）。
   * 失效的记忆仍留在 L2 供溯源，检索默认不再召回，做梦时会被归档到 L3。
   */
  async markInvalid(id: string, invalidAt: number | null = Date.now()): Promise<void> {
    const table = await this.db.getMemoryTable();
    const safeId = this.escapeString(id);
    await (table as any).update({
      where: `id = '${safeId}'`,
      values: { invalidAt: invalidAt ?? 0, updatedAt: Date.now() },
    });
  }

  /** 列出已失效的记忆（供 CLI / 做梦归档用） */
  async listInvalid(): Promise<Memory[]> {
    const table = await this.db.getMemoryTable();
    const results = await (table as any).query().where("`invalidAt` > 0").toArray();
    return this.parseMemories(results);
  }

  async deleteBatch(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const table = await this.db.getMemoryTable();
    // 一条 IN 删除代替逐条 delete（每跑一次都是完整表扫描，几千条会慢到超时）；
    // 中途失败时也把已删掉的部分同步到 L1，再抛出去，不让 L1 和 L2 不一致
    let deleteError: unknown = null;
    try {
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const idList = chunk.map(id => `'${this.escapeString(id)}'`).join(',');
        await table.delete(`id IN (${idList})`);
      }
    } catch (e) {
      deleteError = e;
    }

    // 同步到 Layer 1（删除出错也要同步，L2 已经变了一半）
    try {
      await this.syncToLayer1();
    } catch (e: any) {
      console.error(`[MemoryStore] deleteBatch 后同步 L1 失败:`, e?.message ?? e);
      if (!deleteError) throw e;
    }
    if (deleteError) throw deleteError;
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
      // refined_memory 没有 agent 列（agent 只存在于 L4 碎片），不要伪造 "unknown"
      type: r.type as 'memory' | 'resource' | 'skill' | undefined,
      abstract: r.abstract || undefined,
      overview: r.overview || undefined,
      isPermanent: r.isPermanent ?? false,
      validAt: Number(r.validAt ?? 0) || undefined,
      invalidAt: Number(r.invalidAt ?? 0) || 0,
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


