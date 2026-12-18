/**
 * 原始碎片管理 - Layer 4
 *
 * 特点：
 * - 存储完整对话轮次
 * - 永不删除（只增不减）
 * - 向量化用于检索
 */

import type { LanceDBClient } from "./lancedb";
import { escapeString, parseEmbedding, parseTags } from "./db-utils";
import { SafetyModule } from "../utils/safety";
import { makeArrowTable } from "@lancedb/lancedb";
import { Schema, Field, FixedSizeList, Float32, Utf8, Int64, Int32, List, Bool } from "apache-arrow";

const safety = new SafetyModule();
export interface Fragment {
  id: string;
  content: string;
  embedding: number[];
  sessionId: string;
  from: string;
  timestamp: number;
  tags: string[];
  isDreamed: boolean;
  isFailed: boolean;
  agent: string;
  isExpired: boolean;
  /** 处理失败次数（成功后清零；达到上限才置 is_failed 永久作废） */
  dreamAttempts: number;
  /** 下次可重试时间（毫秒时间戳；0 = 立即可试） */
  dreamRetryAfter: number;
}

export interface AddFragmentOptions {
  content: string;
  id?: string;
  embedding: number[];
  sessionId: string;
  from: string;
  tags?: string[];
  timestamp?: number;
  agent?: string;
}

/** LanceDB 表操作接口（类型安全封装） */
interface LanceTableOps {
  query(): LanceQueryOps;
  vectorSearch(vector: Float32Array | number[]): LanceVectorSearchOps;
  search(query: string, indexType: string, columns: string[]): LanceFtsSearchOps;
  update(input: { where: string; values: Record<string, unknown> }): Promise<void>;
  delete(where: string): Promise<number>;
  add(data: unknown): Promise<{ count: number }>;
  countRows(): Promise<number>;
}

interface LanceQueryOps {
  where(filter: string): LanceQueryOps;
  limit(n: number): LanceQueryOps;
  select(columns: string[]): LanceQueryOps;
  toArray(): Promise<Record<string, unknown>[]>;
}

interface LanceVectorSearchOps {
  limit(n: number): LanceFtsSearchOps;
  toArray(): Promise<Record<string, unknown>[]>;
}

interface LanceFtsSearchOps {
  limit(n: number): LanceFtsSearchOps;
  toArray(): Promise<Record<string, unknown>[]>;
}

/** LanceDB Table 的类型桥接 */
type LanceTable = LanceTableOps & Record<string, unknown>;

// 向量维度不对只提示一次，避免每写一条碎片刷一行
let warnedVectorDim = false;

export class FragmentStore {
  private cache: { fragments: Fragment[]; timestamp: number } | null = null;
  private readonly CACHE_TTL_MS = 10000;

  constructor(private db: LanceDBClient) {}

  private escapeString = escapeString;

  /**
   * 向量统一成 FixedSizeList(1024)：不足补零、超出截断。
   * 维度不对说明 embedding 模型配置错了，必须吼一声，否则会悄悄存进一堆无效向量。
   */
  private normalizeVector(embedding?: number[]): Float32Array {
    const VEC_DIM = 1024;
    if (!embedding || embedding.length === 0) return new Float32Array(VEC_DIM);
    if (embedding.length !== VEC_DIM && !warnedVectorDim) {
      warnedVectorDim = true;
      console.warn(
        `[FragmentStore] embedding 维度 ${embedding.length} ≠ ${VEC_DIM}，已${embedding.length > VEC_DIM ? "截断" : "补零"}。检查 embedding 模型配置（只提示一次）`
      );
    }
    const out = new Float32Array(VEC_DIM);
    for (let i = 0; i < Math.min(embedding.length, VEC_DIM); i++) out[i] = embedding[i];
    return out;
  }

  private toTable(obj: unknown): LanceTable {
    return obj as LanceTable;
  }

  async add(options: AddFragmentOptions): Promise<string> {
    const id = options.id ?? crypto.randomUUID();
    const embedding = this.normalizeVector(options.embedding);

    const fragSchema = new Schema([
      new Field("id", new Utf8(), false),
      new Field("content", new Utf8(), false),
      new Field("embedding", new FixedSizeList(1024, new Field("item", new Float32(), false)), false),
      new Field("sessionId", new Utf8(), false),
      new Field("from", new Utf8(), false),
      new Field("timestamp", new Int64(), false),
      new Field("tags", new List(new Field("item", new Utf8(), true)), false),
      new Field("is_dreamed", new Bool(), false),
      new Field("is_failed", new Bool(), false),
      new Field("agent", new Utf8(), false),
      new Field("is_expired", new Bool(), false),
      new Field("dream_attempts", new Int32(), false),
      new Field("dream_retry_after", new Int64(), false),
    ]);

    const arrowTbl = makeArrowTable([{
      id,
      content: safety.sanitizeContent(options.content).value,
      embedding,
      sessionId: options.sessionId,
      from: options.from,
      timestamp: BigInt(options.timestamp ?? Date.now()),
      tags: options.tags ?? [],
      is_dreamed: false,
      is_failed: false,
      agent: options.agent ?? "unknown",
      is_expired: false,
      dream_attempts: 0,
      dream_retry_after: BigInt(0),
    }], { schema: fragSchema });

    const table = this.toTable(await this.db.getFragmentsTable());
    await table.add(arrowTbl);
    this.cache = null;
    return id;
  }

  async addBatch(fragments: AddFragmentOptions[]): Promise<string[]> {
    const ids: string[] = [];
    const entries = fragments.map(options => ({
      id: crypto.randomUUID(),
      content: safety.sanitizeContent(options.content).value,
      // 与 add() 保持一致：统一由 normalizeVector 补零/截断并转 Float32Array
      // （直接把 number[] 或长向量交给 FixedSizeList(1024) 会在 Arrow 写入时炸）
      embedding: this.normalizeVector(options.embedding),
      sessionId: options.sessionId,
      from: options.from,
      timestamp: BigInt(options.timestamp ?? Date.now()),
      tags: options.tags ?? [],
      is_dreamed: false,
      is_failed: false,
      agent: options.agent ?? "unknown",
      is_expired: false,
      dream_attempts: 0,
      dream_retry_after: BigInt(0),
    }));

    if (entries.length > 0) {
      const fragSchema = new Schema([
        new Field("id", new Utf8(), false),
        new Field("content", new Utf8(), false),
        new Field("embedding", new FixedSizeList(1024, new Field("item", new Float32(), false)), false),
        new Field("sessionId", new Utf8(), false),
        new Field("from", new Utf8(), false),
        new Field("timestamp", new Int64(), false),
        new Field("tags", new List(new Field("item", new Utf8(), true)), false),
        new Field("is_dreamed", new Bool(), false),
        new Field("is_failed", new Bool(), false),
        new Field("agent", new Utf8(), false),
        new Field("is_expired", new Bool(), false),
        new Field("dream_attempts", new Int32(), false),
        new Field("dream_retry_after", new Int64(), false),
      ]);
      const arrowTbl = makeArrowTable(entries, { schema: fragSchema });
      const table = this.toTable(await this.db.getFragmentsTable());
      await table.add(arrowTbl);
      ids.push(...entries.map(e => e.id));
    }
    this.cache = null;
    return ids;
  }

  async getUndreamed(
    limit: number = 200,
    cursorTimestamp?: number,
    oldestFirst: boolean = true,
    cursorDirection: "before" | "after" = "before"
  ): Promise<Fragment[]> {
    const table = this.toTable(await this.db.getFragmentsTable());
    // dream_retry_after：失败过的碎片要等冷却期过了才重新取（0 = 从未失败，立即可取）。
    // 只看 is_failed 的话，一次偶发失败（限流/断网）就永久跳过；现在只有达到重试上限才置 is_failed。
    let filter = `is_dreamed = false AND is_failed = false AND is_expired = false AND dream_retry_after <= ${Date.now()}`;
    if (cursorTimestamp !== undefined) {
      // after 用 >=：同一毫秒的碎片若被批大小截断，用 > 会永久跳过剩下那些。
      // 已处理过的碎片会被 is_dreamed 过滤掉，重复取到的只是未处理的同毫秒兄弟。
      // before 用 <=：反向翻页同理，宁可重复也不漏。
      filter += cursorDirection === "after"
        ? ` AND timestamp >= ${cursorTimestamp}`
        : ` AND timestamp <= ${cursorTimestamp}`;
    }

    // 两段式查询：先只投影 id/timestamp（列存，不读 embedding），排序截断后再回表取整行。
    // 原来整表拉进内存再 slice，8876 条碎片每次都把 1024 维向量全读出来。
    const meta = await table.query().where(filter).select(["id", "timestamp"]).toArray();
    const ordered = meta
      .map((r: Record<string, unknown>) => ({ id: String(r.id), timestamp: Number(r.timestamp) }))
      .sort((a, b) => oldestFirst ? a.timestamp - b.timestamp : b.timestamp - a.timestamp);
    const picked = limit > 0 ? ordered.slice(0, limit) : ordered;
    if (picked.length === 0) return [];

    const idList = picked.map(p => `'${this.escapeString(p.id)}'`).join(",");
    const rows = await table.query().where(`id IN (${idList})`).toArray();
    const byId = new Map<string, Record<string, unknown>>(rows.map((r: Record<string, unknown>) => [String(r.id), r]));

    // 按排序后的顺序返回（回表查询不保证顺序）
    return picked
      .map(p => byId.get(p.id))
      .filter((r): r is Record<string, unknown> => r !== undefined)
      .map(r => this.parseFragments([r])[0]!);
  }

  async getUndreamedCount(): Promise<number> {
    const table = this.toTable(await this.db.getFragmentsTable());
    // 只投影 id，不把 embedding 拉出来
    const raw = await table.query()
      .where(`is_dreamed = false AND is_failed = false AND is_expired = false AND dream_retry_after <= ${Date.now()}`)
      .select(["id"])
      .toArray();
    return raw.length;
  }

  async getFailedCount(): Promise<number> {
    const table = this.toTable(await this.db.getFragmentsTable());
    const raw = await table.query().where("is_failed = true").select(["id"]).toArray();
    return raw.length;
  }

  async resetDreamTags(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const table = this.toTable(await this.db.getFragmentsTable());
    try {
      const whereClause = `id IN (${ids.map(id => `'${this.escapeString(id)}'`).join(',')})`;
      await table.update({ where: whereClause, values: { is_dreamed: false, is_failed: false, dream_attempts: 0, dream_retry_after: 0 } });
    } catch (e: any) {
      console.error(`[FragmentStore] resetDreamTags batch update failed:`, (e as Error).message);
      throw e;
    }
    this.cache = null;
  }

  async markDreamed(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const table = this.toTable(await this.db.getFragmentsTable());
    const whereClause = `id IN (${ids.map(id => `'${this.escapeString(id)}'`).join(',')})`;
    await table.update({ where: whereClause, values: { is_dreamed: true, dream_attempts: 0, dream_retry_after: 0 } });
    console.log(`[FragmentStore] markDreamed: ${ids.length} rows updated`);
    this.cache = null;
  }

  /**
   * 标记处理失败。不再「一次失败永久作废」，而是带指数冷却的重试：
   * - 每次失败 dream_attempts + 1，dream_retry_after = now + min(BASE * 2^(n-1), CAP)
   * - 达到 DREAM_RETRY_MAX_ATTEMPTS 才置 is_failed = true（永久跳过，避免毒碎片无限烧 LLM）
   * - 任意一次成功（markDreamed）计数清零
   * 默认冷却 1、2、4、8 天（第 5 次失败永久作废）。
   * 可调：DREAM_RETRY_MAX_ATTEMPTS(默认5)、DREAM_RETRY_BASE_MINUTES(默认1440=1天)、DREAM_RETRY_MAX_MINUTES(默认11520=8天)
   */
  async markFailed(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const table = this.toTable(await this.db.getFragmentsTable());
    const maxAttempts = Math.max(1, parseInt(process.env.DREAM_RETRY_MAX_ATTEMPTS || "5", 10));
    const baseMinutes = Math.max(1, parseInt(process.env.DREAM_RETRY_BASE_MINUTES || "1440", 10));
    const capMinutes = Math.max(baseMinutes, parseInt(process.env.DREAM_RETRY_MAX_MINUTES || "11520", 10));
    const now = Date.now();

    const whereClause = `id IN (${ids.map(id => `'${this.escapeString(id)}'`).join(',')})`;
    const rows = await table.query().where(whereClause).select(["id", "dream_attempts"]).toArray();

    // 按 prev 次数分组，一组一次 update；where 带上次数做乐观锁，
    // 避免并发两次 markFailed 都读到 prev=0、都写成 1（少算一次失败，冷却白等）
    const groups = new Map<number, { attempts: number; retryAfter: bigint; failed: boolean; ids: string[] }>();
    for (const r of rows) {
      const prev = Number(r.dream_attempts ?? 0);
      const attempts = prev + 1;
      const failed = attempts >= maxAttempts;
      const delayMin = Math.min(baseMinutes * Math.pow(2, prev), capMinutes);
      const retryAfter = failed ? BigInt(0) : BigInt(now + delayMin * 60_000);
      const g = groups.get(prev) ?? { attempts, retryAfter, failed, ids: [] };
      g.ids.push(String(r.id));
      groups.set(prev, g);
    }
    for (const [prev, g] of groups) {
      const idList = g.ids.map(id => `'${this.escapeString(id)}'`).join(',');
      const prevCond = prev === 0 ? `(dream_attempts = 0 OR dream_attempts IS NULL)` : `dream_attempts = ${prev}`;
      await table.update({
        where: `id IN (${idList}) AND ${prevCond}`,
        values: { dream_attempts: g.attempts, dream_retry_after: Number(g.retryAfter), is_failed: g.failed },
      });
    }
    console.log(`[FragmentStore] markFailed: ${ids.length} rows updated (groups=${groups.size}, maxAttempts=${maxAttempts})`);
    this.cache = null;
  }

  async getAll(): Promise<Fragment[]> {
    const now = Date.now();
    if (this.cache && (now - this.cache.timestamp) < this.CACHE_TTL_MS) {
      return this.cache.fragments;
    }
    const table = this.toTable(await this.db.getFragmentsTable());
    const rawResults = await table.query().where('true').toArray();
    const fragments = this.parseFragments(rawResults);
    this.cache = { fragments, timestamp: now };
    return fragments;
  }

  /**
   * 已做梦碎片的轻量投影（只取事件提取需要的列）。
   * getAll() 会把整表连 1024 维向量全拉进内存，这里只读 4 列。
   */
  async getDreamedLight(): Promise<Array<{ id: string; content: string; sessionId: string; timestamp: number }>> {
    const table = this.toTable(await this.db.getFragmentsTable());
    const rows = await table.query()
      .where("is_dreamed = true")
      .select(["id", "content", "sessionId", "timestamp"])
      .toArray();
    return rows.map((r: Record<string, unknown>) => ({
      id: String(r.id),
      content: String(r.content ?? ""),
      sessionId: String(r.sessionId ?? ""),
      timestamp: Number(r.timestamp ?? 0),
    }));
  }

  async getById(id: string): Promise<Fragment | null> {
    const table = this.toTable(await this.db.getFragmentsTable());
    const results = await table.query().where(`id = '${this.escapeString(id)}'`).toArray();
    const fragments = this.parseFragments(results);
    return fragments.length > 0 ? fragments[0] : null;
  }

  async getBySessionId(sessionId: string): Promise<Fragment[]> {
    const table = this.toTable(await this.db.getFragmentsTable());
    // 列名大小写敏感，必须加反引号（双引号在这个方言里是字符串字面量）
    const results = await table.query().where(`\`sessionId\` = '${this.escapeString(sessionId)}'`).toArray();
    return this.parseFragments(results);
  }

  async count(): Promise<number> {
    const table = await this.db.getFragmentsTable();
    return await (table as unknown as LanceTable).countRows();
  }

  /** 全部碎片 id（供断链引用统计；只投影 id 列，不读 embedding） */
  async getAllIds(): Promise<Set<string>> {
    const table = this.toTable(await this.db.getFragmentsTable());
    const rows = await table.query().select(["id"]).toArray();
    return new Set(rows.map((r: Record<string, unknown>) => String(r.id)));
  }

  async search(queryEmbedding: number[], limit: number = 10): Promise<Fragment[]> {
    const table = this.toTable(await this.db.getFragmentsTable());
    try {
      const results = await table.vectorSearch(queryEmbedding).limit(limit).toArray();
      return this.parseFragments(results);
    } catch (error: any) {
      console.warn(`[FragmentStore] Vector search failed: ${(error as Error).message}`);
      return [];
    }
  }

  async searchByKeywords(keywords: string[], limit: number = 10): Promise<Fragment[]> {
    if (keywords.length === 0) return [];
    const table = this.toTable(await this.db.getFragmentsTable());
    // LIKE 通配符要转义：关键词里带 % 或 _ 时（如 "100%"、"snake_case"）会匹配到无关碎片
    const escapeLike = (k: string) =>
      k.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_").replace(/'/g, "''");
    const conditions = keywords.map(k => `content LIKE '%${escapeLike(k)}%'`).join(' OR ');
    const MAX_FETCH = 500;
    const results = await table.query().where(conditions).limit(MAX_FETCH).toArray();
    const fragments = this.parseFragments(results);
    fragments.sort((a, b) => {
      const countA = keywords.filter(k => a.content.includes(k)).length;
      const countB = keywords.filter(k => b.content.includes(k)).length;
      if (countB !== countA) return countB - countA;
      const hasQuoteA = a.content.includes('>') ? 10 : 0;
      const hasQuoteB = b.content.includes('>') ? 10 : 0;
      if (hasQuoteB !== hasQuoteA) return hasQuoteB - hasQuoteA;
      return b.timestamp - a.timestamp;
    });
    return fragments.slice(0, limit);
  }

  async searchHybrid(
    queryEmbedding: number[],
    queryText: string,
    limit: number = 10
  ): Promise<Array<Fragment & { vectorScore: number; bm25Score: number }>> {
    if (!queryText.trim()) return [];
    const vectorResults = await this.search(queryEmbedding, limit * 2);
    const table = this.toTable(await this.db.getFragmentsTable());
    let ftsResults: Fragment[] = [];
    try {
      const raw = await table.search(queryText, 'fts', ['content']).limit(limit * 2).toArray();
      ftsResults = this.parseFragments(raw);
    } catch (error: any) {
      console.warn(`[FragmentStore] FTS search failed: ${(error as Error).message}`);
    }
    const seen = new Set<string>();
    const results: Array<Fragment & { vectorScore: number; bm25Score: number }> = [];
    const vLen = vectorResults.length || 1;
    for (let i = 0; i < vectorResults.length; i++) {
      const f = vectorResults[i];
      seen.add(f.id);
      results.push({ ...f, vectorScore: 1 - (i / vLen), bm25Score: 0 });
    }
    const bLen = ftsResults.length || 1;
    for (let i = 0; i < ftsResults.length; i++) {
      const f = ftsResults[i];
      const existing = results.find(r => r.id === f.id);
      if (existing) {
        existing.bm25Score = 1 - (i / bLen);
      } else {
        results.push({ ...f, vectorScore: 0, bm25Score: 1 - (i / bLen) });
      }
    }
    return results
      .map(r => ({ ...r, combinedScore: r.vectorScore * 0.7 + r.bm25Score * 0.3 }))
      .sort((a, b) => b.combinedScore - a.combinedScore)
      .slice(0, limit);
  }

  async getExpiredCandidates(ttlDays: number = 180): Promise<Fragment[]> {
    const table = this.toTable(await this.db.getFragmentsTable());
    const cutoff = Date.now() - ttlDays * 24 * 60 * 60 * 1000;
    const rawResults = await table.query().where("is_dreamed = true AND is_expired = false").toArray();
    return rawResults
      .filter((r: Record<string, unknown>) => Number(r.timestamp) < cutoff)
      .map((r: Record<string, unknown>) => this.parseFragments([r])[0]!);
  }

  async markExpired(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const table = this.toTable(await this.db.getFragmentsTable());
    try {
      const whereClause = `id IN (${ids.map(id => `'${this.escapeString(id)}'`).join(',')})`;
      await table.update({ where: whereClause, values: { is_expired: true } });
      console.log(`[FragmentStore] markExpired: ${ids.length} rows updated`);
    } catch (e: any) {
      console.error(`[FragmentStore] markExpired batch update failed:`, (e as Error).message);
      throw e;
    }
    this.cache = null;
  }

  /**
   * 按精确 id 物理删除碎片（供 ov delete --with-sources 用）。
   * 只删给定 id，绝不做内容模糊匹配；返回实际删除条数。
   */
  async deleteByIds(ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const table = this.toTable(await this.db.getFragmentsTable());
    const unique = [...new Set(ids)];
    const whereClause = `id IN (${unique.map(id => `'${this.escapeString(id)}'`).join(', ')})`;
    // 只数行数不读整行：碎片带 1024 维向量，全读回来只为算个数太亏
    const before = await (table as any).countRows(whereClause);
    if (before === 0) return 0;
    await table.delete(whereClause);
    this.cache = null;
    return before;
  }

  async deleteExpiredFragments(cleanupAgeDays: number = 90): Promise<number> {
    const table = this.toTable(await this.db.getFragmentsTable());
    const cutoff = Date.now() - cleanupAgeDays * 24 * 60 * 60 * 1000;
    const rawResults = await table.query().where("is_expired = true AND timestamp < " + cutoff).toArray();
    if (rawResults.length === 0) return 0;
    const ids = rawResults.map((r: Record<string, unknown>) => r.id as string);
    // 分块删：几千个 id 拼成一条超长 IN 容易撞查询长度上限
    let deleted = 0;
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const whereClause = `id IN (${chunk.map((id: string) => `'${this.escapeString(id)}'`).join(', ')})`;
      // 不吞异常：调用方（每月大扫除）必须知道删除失败，否则会以为清理成功、磁盘继续涨
      await table.delete(whereClause);
      deleted += chunk.length;
    }
    console.log(`[FragmentStore] 物理删除 ${deleted} 条过期碎片 (age >= ${cleanupAgeDays}天)`);
    this.cache = null;
    return deleted;
  }

  private parseFragments(results: Record<string, unknown>[]): Fragment[] {
    return results.map(r => ({
      id: r.id as string,
      content: r.content as string,
      embedding: this.parseEmbedding(r.embedding),
      sessionId: r.sessionId as string,
      from: r.from as string,
      timestamp: Number(r.timestamp),
      tags: this.parseTags(r.tags),
      isDreamed: (r.is_dreamed as boolean) ?? false,
      isFailed: (r.is_failed as boolean) ?? false,
      agent: (r.agent as string) ?? "unknown",
      isExpired: (r.is_expired as boolean) ?? false,
      dreamAttempts: Number(r.dream_attempts ?? 0),
      dreamRetryAfter: Number(r.dream_retry_after ?? 0),
    }));
  }

  private parseEmbedding = parseEmbedding;
  private parseTags = parseTags;
}
