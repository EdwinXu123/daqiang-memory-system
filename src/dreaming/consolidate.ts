/**
 * 整合模块 - 做梦整理的核心
 * 
 * 职责：
 * 1. 摘要碎片（Fragment → Memory）
 * 2. 合并相似记忆（带去重）
 * 3. 矛盾检测与解决
 * 4. 评分
 */

import { Fragment } from "../data/fragments";
import { Memory } from "../data/memory";
import { DREAM_PROMPTS } from "./prompts";
import type { EmbeddingService } from "../embedding";
import { cosineSimilarity } from "../embedding";
import { DreamEventLogger } from "../utils/event-logger";

export interface LLMClient {
  complete(prompt: string, operation?: string): Promise<string>;
}

/**
 * merge 步骤判定「LLM 条目是某条输入记忆的改写」的最低余弦相似度。
 * 0.25 太低：仅共享词汇的不同主题也会被错配，继承错误的 score/sourceFragments。
 * 0.5 仍低于 bge-m3 对同义改写常见的 0.6–0.8，不会漏掉真正的合并。
 */
const MERGE_MATCH_MIN_SIM = 0.5;

export interface MemoryEntry {
  content: string;
  tags?: string[];
  sourceIds?: string[];
  /** 合并类输出用：本条对应哪些输入编号（按输入顺序） */
  indices?: number[];
}

export interface ConflictResolution {
  entry1: string;
  entry2: string;
  resolution: "keep_first" | "keep_second" | "merge" | "delete_both";
  winner?: string;
}

/**
 * 解析 LLM 返回的 JSON 记忆条目
 */
interface ParseResult {
  entries?: MemoryEntry[];
  conflicts?: ConflictResolution[];
  unchanged?: string[];
  scores?: Record<string, number>;
}

/**
 * 解析 LLM 返回的 JSON 条目
 * 
 * 2026-05-02 重构：加入冲突处理和支持 ConflictResolution 
 */
interface ConflictResult {
  conflicts?: ConflictResolution[];
  unchanged?: string[];
}

/**
 * 记忆整合服务
 * 处理碎片整理、合并、矛盾检测、评分
 */
export class DreamingService {

  constructor(
    private llm: LLMClient,
    private embeddingService?: EmbeddingService,
    private eventLogger?: DreamEventLogger
  ) {}

  /** 包装 llm.complete() 并记录事件日志 */
  private async llmComplete(prompt: string, operation: string): Promise<string> {
    const start = Date.now();
    const response = await this.llm.complete(prompt, operation);
    const duration = Date.now() - start;
    this.eventLogger?.llmCall(operation, duration, `prompt_len=${prompt.length}`);
    return response;
  }

  /**
   * 整合碎片和现有记忆
   */
  async consolidate(fragments: Fragment[], memories: Memory[]): Promise<Memory[]> {
    if (fragments.length === 0 && memories.length === 0) {
      return [];
    }

    const batchId = Date.now();
    this.eventLogger?.consolidateStart(batchId, fragments.length);

    // 1. 摘要碎片
    const t1 = Date.now();
    const summarizedFragments = await this.summarizeFragments(fragments);
    this.eventLogger?.consolidateStep("summarize", Date.now() - t1, `input=${fragments.length} → output=${summarizedFragments.length}`);

    // 2. 新摘要之间去重合并（不传全量 L2，避免上下文爆炸）
    //    旧 L2 的去重由 dreamloop 的 content 检查负责
    const t2 = Date.now();
    const mergedMemories = await this.mergeMemories(summarizedFragments);
    this.eventLogger?.consolidateStep("merge", Date.now() - t2, `input=${summarizedFragments.length} → output=${mergedMemories.length}`);

    // 3. 矛盾检测（只检新合并的记忆，不相干的旧 L2 不会矛盾）
    const t3 = Date.now();
    const resolved = await this.resolveContradictions(mergedMemories);
    this.eventLogger?.consolidateStep("contradiction", Date.now() - t3, `input=${mergedMemories.length} → output=${resolved.length}`);

    // 4. 去重（先于评分，只看 embedding，不看分）
    const t4 = Date.now();
    const deduplicated = this.deduplicateMemories(resolved);
    this.eventLogger?.consolidateStep("dedup", Date.now() - t4, `input=${resolved.length} → output=${deduplicated.length}`);

    // 5. 评分
    const t5 = Date.now();
    const scored = await this.scoreMemories(deduplicated);
    this.eventLogger?.consolidateStep("score", Date.now() - t5, `input=${deduplicated.length} → output=${scored.length}`);

    // 6. 生成 L0/L1 摘要
    const t6 = Date.now();
    const withSummaries = await this.generateSummaries(scored);
    this.eventLogger?.consolidateStep("summarize", Date.now() - t6, `input=${scored.length} → output=${withSummaries.length}`);

    this.eventLogger?.consolidateEnd(batchId, summarizedFragments.length, scored.length, Date.now() - t1);

    return withSummaries;
  }

  /**
   * 去重：移除内容相似度过高的记忆，保留先出现的
   * 2026-05-02 改为在评分前执行，不看分，按原序保留
   */
  private deduplicateMemories(memories: Memory[]): Memory[] {
    if (memories.length === 0) return [];

    const toKeep: Memory[] = [];

    for (const mem of memories) {
      let isDuplicate = false;
      for (const kept of toKeep) {
        // 内容完全相同直接判重（以前这个条件要求 content 不相等，完全相同的两条反而都保留）
        if (kept.content === mem.content) {
          isDuplicate = true;
          break;
        }
        if (
          mem.embedding &&
          kept.embedding &&
          mem.embedding.length > 0 &&
          kept.embedding.length > 0 &&
          mem.embedding.some(v => v !== 0) &&
          kept.embedding.some(v => v !== 0)
        ) {
          const sim = cosineSimilarity(mem.embedding, kept.embedding);
          if (sim > 0.85) {
            isDuplicate = true;
            break;
          }
        }
      }
      if (!isDuplicate) {
        toKeep.push(mem);
      }
    }

    return toKeep;
  }

  /**
   * 摘要碎片 - 将对话碎片整理成记忆条目
   * 2026-05-02 优化：每个碎片前加 [时间] [来源] 前缀，不同来源互不干扰
   */
  private async summarizeFragments(fragments: Fragment[]): Promise<Memory[]> {
    if (fragments.length === 0) {
      return [];
    }

    // 每条碎片标上时间+来源+批次编号（F1、F2…），模型可用编号标注来源
    const fragmentTexts = fragments.map((f, i) => {
      const time = new Date(f.timestamp).toLocaleString('zh-CN', { hour12: false });
      const from = f.from || '未知';
      return `[${time}] [${from}] [F${i + 1}] ${f.content}`;
    });
    const prompt = DREAM_PROMPTS.summarize
      .replace("{fragments}", fragmentTexts.join("\n---\n"));

    let entries = this.parseMemoryEntries(
      await this.llmComplete(prompt, "summarize"),
      fragments.map(f => f.id)
    );

    // 容错重试（2026-11-13）：非空碎片却 0 条产出 = JSON 崩了或模型没按格式来。
    // 追加"严格 JSON"提醒重问，最多 2 次；仍 0 条则由 dreamloop 的零产出守卫 park 住。
    const MAX_SUMMARIZE_RETRIES = 2;
    for (let attempt = 1; attempt <= MAX_SUMMARIZE_RETRIES && entries.length === 0; attempt++) {
      console.warn(`[DreamingService] summarize 产出 0 条（${fragments.length} 碎片），重试 ${attempt}/${MAX_SUMMARIZE_RETRIES}`);
      const reinforcedPrompt = prompt +
        '\n\n【重要】上一次的输出无法解析为合法 JSON。这次必须只输出一个合法 JSON 对象 ' +
        '{"entries":[{"content":"...","tags":["..."]},...]}，不要输出裸数组、不要有多余文字、不要漏掉引号或括号。';
      const retryResponse = await this.llmComplete(reinforcedPrompt, `summarize_retry${attempt}`);
      const retryEntries = this.parseMemoryEntries(retryResponse, fragments.map(f => f.id));
      if (retryEntries.length > 0) {
        entries = retryEntries;
        this.eventLogger?.consolidateStep("summarize_repaired", 0, `retry${attempt} recovered ${retryEntries.length} entries`);
      }
    }

    // 覆盖率补漏：sourceIds 能告诉我们哪些碎片一条记忆都没落到，单独补一轮
    const covered = new Set(entries.flatMap(e => e.sourceIds || []));
    const hasExplicitSources = entries.some(e => (e.sourceIds || []).length > 0);
    const uncovered = hasExplicitSources ? fragments.filter(f => !covered.has(f.id)) : [];
    if (entries.length > 0 && uncovered.length > 0) {
      const topUpTexts = uncovered.map((f, i) => {
        const time = new Date(f.timestamp).toLocaleString('zh-CN', { hour12: false });
        return `[${time}] [${f.from || '未知'}] [F${i + 1}] ${f.content}`;
      });
      const topUpPrompt = DREAM_PROMPTS.summarizeTopUp.replace("{fragments}", topUpTexts.join("\n---\n"));
      const topUpEntries = this.parseMemoryEntries(
        await this.llmComplete(topUpPrompt, "summarize_topup"),
        uncovered.map(f => f.id)
      );
      if (topUpEntries.length > 0) {
        entries = entries.concat(topUpEntries);
        this.eventLogger?.consolidateStep("summarize_topup", 0, `uncovered=${uncovered.length} → +${topUpEntries.length} entries`);
      }
    }

    const newContents = entries.map(e => e.content);
    let embeddings: (number[] | null)[] = [];
    if (this.embeddingService) {
      // 不吞异常：embedding 失败就必须中止本轮，否则零向量会被写进 L2、这条记忆从此检索不到
      embeddings = await this.embeddingService.embedBatch(newContents, 10, 500);
      const failed = embeddings.findIndex(x => !x);
      if (failed >= 0) {
        throw new Error(`第 ${failed} 条 embedding 失败，跳过本轮合并写入（下次做梦重试）`);
      }
    } else {
      embeddings = newContents.map(() => new Array(1024).fill(0));
    }

    const results: Memory[] = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      results.push({
        id: crypto.randomUUID(),
        content: e.content,
        embedding: embeddings[i] || new Array(1024).fill(0),
        score: 4,  // 初始基础分，后面 scoreMemories() 会覆盖
        tags: e.tags || [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
        sourceFragments:
          e.sourceIds && e.sourceIds.length > 0
            ? e.sourceIds
            // 模型没给来源时，退化成「本批全部碎片」而不是随便取前 10 个
            : fragments.map(f => f.id),
        // 注意：这里绝不能截断。sourceFragments 决定碎片 180 天后的 TTL 豁免，
        // 截掉的那些来源碎片会被当「从未被引用」过期、最终物理删除，溯源不可恢复。
      });
    }

    return results;
  }

  /**
   * 合并相似记忆（永远一次性处理，不再分批）
   * 2026-05-02 重构：用 embedding cosine 匹配替代 substring 匹配
   */
  private async mergeMemories(memories: Memory[]): Promise<Memory[]> {
    if (memories.length === 0) {
      return [];
    }

    const prompt = DREAM_PROMPTS.merge
      .replace("{memories}", memories.map((m, i) => `[${i}] ${m.content}`).join("\n---\n"));

    const response = await this.llmComplete(prompt, "merge");
    const entries = this.parseMemoryEntries(response, []);

    // 先确保输入记忆都有 embedding
    const ensuredMemories = await this.ensureEmbeddings(memories);

    const results: Memory[] = [];
    const used = new Set<number>();  // 已匹配的输入索引

    for (const e of entries) {
      // 优先按 LLM 给的输入编号配对：编号是确定的，不依赖「模型改写措辞后还算不算相似」
      const idxs = (e.indices ?? []).filter(i => i >= 0 && i < ensuredMemories.length && !used.has(i));
      if (idxs.length > 0) {
        idxs.forEach(i => used.add(i));
        const matched = idxs.map(i => ensuredMemories[i]);
        const sameAsSingle = matched.length === 1 && e.content.trim() === matched[0].content.trim();
        if (sameAsSingle) {
          // 没合并、内容也没改 → 保留旧数据（不换 id、不重算向量）
          const m = matched[0];
          results.push({
            ...m,
            tags: e.tags && e.tags.length > 0 ? e.tags : m.tags,
            updatedAt: Date.now()
          });
          continue;
        }
        // 真合并了 → 新内容新向量；分数取被合并条目里最高的，标签/来源取并集
        let newEmb = matched[0].embedding ?? new Array(1024).fill(0);
        if (this.embeddingService && e.content) {
          try {
            newEmb = await this.embeddingService.embed(e.content);
          } catch { /* embedding 失败就沿用被合并条目的向量 */ }
        }
        results.push({
          id: crypto.randomUUID(),
          content: e.content,
          embedding: newEmb,
          score: Math.max(...matched.map(m => m.score ?? 0)),
          tags: [...new Set([...(e.tags || []), ...matched.flatMap(m => m.tags || [])])],
          createdAt: Date.now(),
          updatedAt: Date.now(),
          sourceFragments: [...new Set([...(e.sourceIds || []), ...matched.flatMap(m => m.sourceFragments || [])])]
        });
        continue;
      }

      // 没给编号（模型没按格式输出 / 走了解析兜底）→ 退回向量匹配
      let bestIdx = -1;
      let bestSim = 0;
      // 同一条目要对每个输入算相似度：embedding 只算一次，别在循环里重复请求
      let entryEmb: number[] | null = null;
      for (let i = 0; i < ensuredMemories.length; i++) {
        if (used.has(i)) continue;
        const inputContent = ensuredMemories[i].content;

        // 先做精确匹配（快查）
        if (e.content.trim() === inputContent.trim()) {
          bestIdx = i;
          bestSim = 1;
          break;
        }

        // embedding 相似度匹配
        if (this.embeddingService && e.content) {
          const inputEmb = ensuredMemories[i].embedding;
          if (inputEmb && inputEmb.some(v => v !== 0)) {
            try {
              if (!entryEmb) entryEmb = await this.embeddingService.embed(e.content);
              const sim = cosineSimilarity(entryEmb, inputEmb);
              if (sim > bestSim) {
                bestSim = sim;
                bestIdx = i;
              }
            } catch {
              // embed 失败，跳过
            }
          }
        }
      }

      if (bestIdx === -1 || bestSim < MERGE_MATCH_MIN_SIM) {
        // 全新条目 → 生成 embedding 并添加
        let embedding = new Array(1024).fill(0);
        if (this.embeddingService && e.content) {
          try {
            embedding = await this.embeddingService.embed(e.content);
          } catch { /* 保持全零 */ }
        }
        results.push({
          id: crypto.randomUUID(),
          content: e.content,
          embedding,
          score: 4,
          tags: e.tags || [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
          sourceFragments: e.sourceIds || []
        });
        continue;
      }

      used.add(bestIdx);
      const matched = ensuredMemories[bestIdx];
      const isExactMatch = bestSim >= 0.99;

      if (isExactMatch) {
        // 内容完全相同 → 保留旧数据
        results.push({
          id: matched.id,
          content: matched.content,
          embedding: matched.embedding,
          score: matched.score,
          tags: e.tags || matched.tags || [],
          createdAt: matched.createdAt,
          updatedAt: Date.now(),
          sourceFragments: [
            ...new Set([...(e.sourceIds || []), ...(matched.sourceFragments || [])])
          ]
        });
      } else {
        // 高度相似但内容有改动（合并了）→ 新 embedding，保留评分
        let newEmb = new Array(1024).fill(0);
        if (this.embeddingService && e.content) {
          try {
            newEmb = await this.embeddingService.embed(e.content);
          } catch {
            newEmb = matched.embedding;
          }
        }
        results.push({
          id: crypto.randomUUID(),
          content: e.content,
          embedding: newEmb,
          score: matched.score,
          tags: e.tags || matched.tags || [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
          sourceFragments: [
            ...new Set([...(e.sourceIds || []), ...(matched.sourceFragments || [])])
          ]
        });
      }
    }

    // 保留未被匹配到的输入记忆（LLM 省略的）
    for (let i = 0; i < ensuredMemories.length; i++) {
      if (!used.has(i)) {
        results.push(ensuredMemories[i]);
      }
    }

    return results;
  }

  /**
   * 确保记忆都有 embedding
   */
  private async ensureEmbeddings(memories: Memory[]): Promise<Memory[]> {
    const needsEmbed = memories.filter(m => !m.embedding || m.embedding.every(v => v === 0));
    if (needsEmbed.length === 0) return memories;

    const contents = needsEmbed.map(m => m.content);
    let embeds: (number[] | null)[] = [];
    if (this.embeddingService) {
      embeds = await this.embeddingService.embedBatch(contents, 10, 500);
    } else {
      embeds = contents.map(() => null);
    }

    return memories.map(m => {
      if (!m.embedding || m.embedding.every(v => v === 0)) {
        const idx = needsEmbed.indexOf(m);
        const got = embeds[idx];
        // 拿不到就保持原样，不写零向量占位
        return got ? { ...m, embedding: got } : m;
      }
      return m;
    });
  }

  /**
   * 矛盾检测与解决
   * 2026-05-02 重构：用编号索引匹配替代文本匹配，区分过时/冲突
   */
  private async resolveContradictions(memories: Memory[]): Promise<Memory[]> {
    if (memories.length < 2) {
      return memories;
    }

    // 编号必须按时间从旧到新：「keep_newer 保留编号大的」只有在编号=时间序时才成立。
    // 批内顺序是 consolidate 产出的顺序，不是时间序，直接编号会把新记忆当旧的删掉。
    const ordered = [...memories].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    const numberedText = ordered.map((m, i) => `[${i}] ${m.content}`).join("\n---\n");
    const prompt = DREAM_PROMPTS.contradiction
      .replace("{memories}", numberedText);

    const response = await this.llmComplete(prompt, "contradiction");
    const resolved = this.applyContradictionResolution(ordered, response);

    // 恢复调用方原有顺序（按 id 对回；矛盾处理不会改 id）
    const pos = new Map(memories.map((m, i) => [m.id, i]));
    resolved.sort((a, b) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));

    // 矛盾处理后重新生成 embedding（content 可能变了）
    return this.ensureEmbeddings(resolved);
  }

  /**
   * 应用矛盾解析结果（用 LLM 返回的 index 直接索引，不依赖文本匹配）
   */
  private applyContradictionResolution(memories: Memory[], response: string): Memory[] {
    const parsed = this.parseJson<{
      contradictions: { index1: number; index2: number; resolution: string; reason?: string }[];
      removed: number[];
      retained: number[];
    }>(response);

    if (!parsed) {
      return memories;
    }

    const toRemove = new Set<number>();

    // 优先用 contradictions 数组处理
    if (parsed.contradictions && parsed.contradictions.length > 0) {
      for (const c of parsed.contradictions) {
        if (!Number.isFinite(c.index1) || !Number.isFinite(c.index2)) continue;
        if (c.index1 < 0 || c.index1 >= memories.length) continue;
        if (c.index2 < 0 || c.index2 >= memories.length) continue;

        switch (c.resolution) {
          case "keep_newer":
            // 保留编号大的（新的），删除编号小的（旧的）
            toRemove.add(Math.min(c.index1, c.index2));
            break;
          case "keep_both":
            // 两条都保留，更新内容标注冲突
            const keepIdx = Math.max(c.index1, c.index2);
            const oldIdx = Math.min(c.index1, c.index2);
            if (!toRemove.has(keepIdx)) {
              memories[keepIdx] = {
                ...memories[keepIdx],
                content: `${memories[keepIdx].content}\n（冲突说明：${memories[oldIdx].content !== memories[keepIdx].content ? `旧条目含不同信息：${memories[oldIdx].content}` : c.reason || ""}）`,
                // 内容变了，旧向量作废：留空数组让 ensureEmbeddings 重算
                // （否则按新内容搜不到、旧向量又会命中错误内容）
                embedding: [],
              };
            }
            break;
        }
      }
    }

    // 再用 removed/retained 列表兜底
    if (parsed.removed && parsed.removed.length > 0) {
      for (const idx of parsed.removed) {
        if (Number.isFinite(idx) && idx >= 0 && idx < memories.length) {
          toRemove.add(idx);
        }
      }
    }

    return memories.filter((_, i) => !toRemove.has(i));
  }

  /**
   * 新旧时效检查：把新记忆和 L2 里最相近的旧记忆配对，让 LLM 判断旧的是否已被取代。
   *
   * 返回需要标为失效的旧记忆 id（调用方负责写 invalidAt）。
   * 只处理「旧说法被推翻」；补充、矛盾一律保留，避免误杀。
   */
  async resolveSuperseded(
    newMemories: Memory[],
    existingMemories: Memory[],
    options: { minSimilarity?: number; maxPairs?: number; minAgeMs?: number; maxInvalidations?: number } = {}
  ): Promise<{ id: string; reason: string }[]> {
    const minSim = options.minSimilarity ?? 0.85;
    const maxPairs = options.maxPairs ?? 30;
    const minAgeMs = options.minAgeMs ?? 3 * 86400_000;

    // 只拿「像事实」的旧记忆当候选：
    // - 对话流水账（USER:/ASSISTANT: 开头）不是事实，误杀代价大于收益
    // - 太新的旧记忆不算「旧」，刚写进去就被判失效几乎必是误判
    const now = Date.now();
    const candidates = existingMemories.filter(
      m => !m.isPermanent
        && !m.invalidAt
        && m.embedding && m.embedding.length > 0
        && !isConversationLog(m.content)
        && now - (m.createdAt || 0) >= minAgeMs
    );
    if (candidates.length === 0 || newMemories.length === 0) return [];

    const newIds = new Set(newMemories.map(m => m.id));
    const pairs: { newMem: Memory; oldMem: Memory }[] = [];
    const usedOld = new Set<string>();

    for (const nm of newMemories) {
      if (pairs.length >= maxPairs) break;
      if (!nm.embedding || nm.embedding.length === 0) continue;
      let best: Memory | null = null;
      let bestSim = -1;
      for (const om of candidates) {
        if (usedOld.has(om.id)) continue;
        const s = cosineArrayLike(nm.embedding, om.embedding!);
        if (s > bestSim) { bestSim = s; best = om; }
      }
      // 同 id 说明这条旧记忆被就地更新了，不需要失效
      if (best && bestSim >= minSim && !newIds.has(best.id)) {
        usedOld.add(best.id);
        pairs.push({ newMem: nm, oldMem: best });
      }
    }

    if (pairs.length === 0) return [];

    const prompt = DREAM_PROMPTS.supersede.replace(
      "{pairs}",
      pairs.map((p, i) => `[${i}]\n新: ${p.newMem.content}\n旧: ${p.oldMem.content}`).join("\n\n")
    );

    const response = await this.llmComplete(prompt, "supersede");
    const parsed = this.parseJson<{
      pairs: { index: number; verdict: string; attribute?: string; old_value?: string; new_value?: string; reason?: string }[]
    }>(response);
    if (!parsed?.pairs) return [];

    // 护栏（本地小模型判定不稳，宁可少标不可错标）：
    // - 必须给出被推翻的具体属性 + 新旧值，写不出来说明它自己也不确定
    // - 单轮最多失效 maxInvalidations 条，异常批量误判时兜底
    const maxInvalidations = options.maxInvalidations ?? 5;
    const out: { id: string; reason: string }[] = [];
    const seenIds = new Set<string>();
    for (const p of parsed.pairs) {
      if (p.verdict !== "superseded") continue;
      const attr = (p.attribute || "").trim();
      const oldVal = (p.old_value || "").trim();
      const newVal = (p.new_value || "").trim();
      if (!attr || !oldVal || !newVal) continue;
      const pair = pairs[p.index];
      if (!pair || seenIds.has(pair.oldMem.id)) continue;
      seenIds.add(pair.oldMem.id);
      out.push({ id: pair.oldMem.id, reason: `${attr}: ${oldVal} → ${newVal}${p.reason ? `（${p.reason}）` : ""}` });
      if (out.length >= maxInvalidations) break;
    }
    return out;
  }

  /**
   * 为记忆评分（一次性批量评分，不再逐条调用）
   */
  private async scoreMemories(memories: Memory[]): Promise<Memory[]> {
    if (memories.length === 0) return [];

    // 一次性批量评分，把所有记忆打包到一个 prompt 里
    const prompt = DREAM_PROMPTS.scoreBatch
      .replace("{memories}", memories.map((m, i) => `[${i}] ${m.content}`).join("\n\n"));

    const response = await this.llmComplete(prompt, "scoreBatch");
    const parsed = this.parseJson<{ scores: Record<string, number> }>(response);

    const scoreMap = parsed?.scores || {};

    return memories.map((m, idx) => {
      // 用索引 [idx] 匹配 LLM 返回的分数
      const indexKey = `[${idx}]`;
      let score = scoreMap[indexKey] ?? scoreMap[m.id] ?? scoreMap[m.content] ?? 5;
      return {
        ...m,
        score: Math.max(0, Math.min(10, score)),
        updatedAt: Date.now()
      };
    });
  }

  /**
   * 过滤掉 LLM 残渣输出、无意义内容、过短条目
   */
  private isValidMemoryContent(content: string): boolean {
    const trimmed = content.trim();
    if (trimmed.length < 10) return false;

    // LLM 元输出残渣过滤
    const llmGarbagePatterns = [
      /^Analyze the (Request|Input Data|Content|Text):/i,
      /^Process(ing)? the/i,
      /^I am (an AI|a large language model)/i,
      /^As an AI/i,
      /^Based on (the|my|your)/i,
      /^Here('s| is)/i,
      /^Let me/i,
      /^Sure/i,
      /^I('d| will| can)/i,
      /^The (user|assistant) (said|asked|mentioned)/i,
      /^根据/i,
      /^基于/i,
      /^让我/i,
      /^我(是|作为)/i,
    ];

    for (const pattern of llmGarbagePatterns) {
      if (pattern.test(trimmed)) return false;
    }

    return true;
  }

  /**
   * 过滤有效条目
   */
  private filterValidEntries(entries: MemoryEntry[]): MemoryEntry[] {
    return entries.filter(e => this.isValidMemoryContent(e.content));
  }

  /**
   * 把模型返回的来源标注解析成真实碎片 id：
   * - 真实 id → 原样保留（必须在本批内，编造的 id 会污染溯源）
   * - F3 / #3 / 3 这类批次编号 → 映射到本批第 3 条碎片
   * 去重后返回。
   */
  private resolveSourceIds(raw: unknown, sourceIds: string[]): string[] {
    if (!Array.isArray(raw)) return [];
    const allowed = new Set(sourceIds);
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string") continue;
      let id: string | undefined;
      if (allowed.has(item)) {
        id = item;
      } else {
        const m = /^[#Ff]?(\d+)$/.exec(item.trim());
        if (m) {
          const n = Number(m[1]);
          if (n >= 1 && n <= sourceIds.length) id = sourceIds[n - 1];
        }
      }
      if (id) out.push(id);
    }
    return Array.from(new Set(out));
  }

  /**
   * 解析 LLM 返回的记忆条目（核心函数）
   */
  parseMemoryEntries(text: string, sourceIds: string[]): MemoryEntry[] {
    const parsed = this.parseJson<ParseResult>(text);

    if (parsed?.entries && Array.isArray(parsed.entries)) {
      const entries = parsed.entries
        .map((e, i) => {
          // 数组里混进 null/非对象时（模型偶发输出）旧代码直接访问 e.sourceIds 抛 TypeError，
          // 整批记忆因此丢失；这里跳过坏条目，其余照常解析。
          if (!e || typeof e !== "object") return null;
          let inferredSourceIds: string[] = [];
          if (e.sourceIds && Array.isArray(e.sourceIds) && e.sourceIds.length > 0) {
            // 只接受本批真实存在的 id 或 F 编号：模型编造的 id 会污染溯源，
            // 还会让真实来源碎片失去 TTL 豁免（180 天后被过期、270 天后物理删除）。
            inferredSourceIds = this.resolveSourceIds(e.sourceIds, sourceIds);
          }
          if (inferredSourceIds.length === 0 && sourceIds.length === parsed.entries!.length) {
            // 只有条数一一对应时按下标分配才说得通；条数不同时宁可为空，也不要张冠李戴
            inferredSourceIds = [sourceIds[i]];
          }
          return {
            content: e.content || "",
            tags: e.tags || [],
            sourceIds: inferredSourceIds,
            // merge 的输出带输入编号；其它提示词没有这个字段，保持 undefined
            indices: Array.isArray(e.indices)
              ? e.indices.filter((n: unknown): n is number => typeof n === "number" && Number.isInteger(n))
              : undefined
          };
        })
        .filter((e) => e !== null) as MemoryEntry[];
      return this.filterValidEntries(entries);
    }

    // 严格 JSON 解析失败 → 容错抢救：坏 JSON 里完好的条目逐个捞回
    // （2026-11-13：4B 偶发括号错位，旧正则兜底捞不回来 → 整批 0 条静默丢失）
    const salvaged = this.salvageMemoryEntries(text);
    if (salvaged.length > 0) {
      const withSources = salvaged.map((e, i) => ({
        ...e,
        sourceIds: e.sourceIds && e.sourceIds.length > 0
          ? this.resolveSourceIds(e.sourceIds, sourceIds)
          : (sourceIds.length === salvaged.length ? [sourceIds[i]] : []),
      }));
      return this.filterValidEntries(withSources);
    }

    // 抢救也捞不到，再走正则提取
    return this.parseMemoryEntriesFallback(text, sourceIds);
  }

  /**
   * 正则匹配备用解析
   */
  private parseMemoryEntriesFallback(text: string, sourceIds: string[]): MemoryEntry[] {
    const entries: MemoryEntry[] = [];

    // 尝试匹配 bullet points 或 numbered list
    const bulletRegex = /^[-\*•] (.+)$/gm;
    const numberedRegex = /^\d+\. (.+)$/gm;

    let match;
    while ((match = bulletRegex.exec(text)) !== null) {
      entries.push({
        content: match[1].trim(),
        sourceIds: []
      });
    }

    if (entries.length === 0) {
      while ((match = numberedRegex.exec(text)) !== null) {
        entries.push({
          content: match[1].trim(),
          sourceIds: []
        });
      }
    }

    // 如果还是没匹配到，不存 raw text（会导致 LLM 残渣进入记忆）
    return this.filterValidEntries(entries);
  }

  /**
   * 从文本中提取所有顶层配平的 {...} 块（感知字符串与转义）
   * 用于 JSON 容错：外层结构坏了也没关系，逐块把完好的对象捞回来
   */
  private extractBalancedBlocks(text: string): string[] {
    const blocks: string[] = [];
    let depth = 0;
    let start = -1;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) { escaped = false; continue; }
        if (ch === "\\") { escaped = true; continue; }
        if (ch === '"') { inString = false; }
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === "}") {
        if (depth > 0) {
          depth--;
          if (depth === 0 && start >= 0) {
            blocks.push(text.substring(start, i + 1));
            start = -1;
          }
        }
      }
    }
    return blocks;
  }

  /**
   * JSON 容错抢救（2026-11-13）：
   * 4B 模型偶发输出括号错位/漏引号的坏 JSON（严格 JSON.parse 直接挂掉，
   * 旧正则兜底对 JSON 结构无效 → 整批 0 条，碎片却被标记已处理 = 静默丢数据）。
   * 策略：把配平的 {...} 块逐个 JSON.parse，是记忆条目就收下来；
   * 块本身坏了就递归进它的内部继续捞完好的子条目。
   */
  private salvageMemoryEntries(text: string): MemoryEntry[] {
    const collected: MemoryEntry[] = [];
    const seen = new Set<string>();

    const pushSalvaged = (e: any): void => {
      if (!e || typeof e.content !== "string" || !e.content.trim()) return;
      const key = e.content.trim();
      if (seen.has(key)) return;
      seen.add(key);
      collected.push({
        content: e.content,
        tags: Array.isArray(e.tags) ? e.tags.filter((t: unknown) => typeof t === "string") : [],
        sourceIds: Array.isArray(e.sourceIds) ? e.sourceIds.filter((s: unknown) => typeof s === "string") : [],
      });
    };

    const collectFrom = (block: string): void => {
      let obj: any;
      try {
        obj = JSON.parse(block);
      } catch {
        // 这个块自身坏：递归进内部找完好的子条目（严格变短，保证终止）
        for (const sub of this.extractBalancedBlocks(block.slice(1, -1))) {
          collectFrom(sub);
        }
        return;
      }
      if (obj && typeof obj === "object") {
        if (Array.isArray(obj.entries)) {
          for (const e of obj.entries) pushSalvaged(e);
        } else {
          pushSalvaged(obj);
        }
      }
    };

    for (const block of this.extractBalancedBlocks(text)) {
      collectFrom(block);
    }
    return collected;
  }

  /**
   * 从 LLM 响应中解析 JSON
   */
  private parseJson<T>(text: string): T | null {
    // 尝试直接解析
    try {
      return JSON.parse(text) as T;
    } catch {
      // 尝试从 markdown 代码块中提取
      const codeBlockMatch = text.match(/```(?:json)?\s*\n([\s\S]*?)```/);
      if (codeBlockMatch) {
        try {
          return JSON.parse(codeBlockMatch[1]) as T;
        } catch {
          // 尝试从第一个 { 到最后一个 } 提取
        }
      }

      // 尝试从文本中提取 JSON 对象
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          return JSON.parse(jsonMatch[0]) as T;
        } catch {
          // 所有解析方式都失败
        }
      }
    }

    return null;
  }

  /**
   * 生成 L0/L1 摘要
   */
  private async generateSummaries(memories: Memory[]): Promise<Memory[]> {
    if (memories.length === 0) {
      return memories;
    }

    // 只处理没有摘要的记忆
    const needSummary = memories.filter(m => !m.abstract);
    if (needSummary.length === 0) {
      return memories;
    }

    // 构建 prompt
    const numberedText = needSummary.map((m, i) => `[${i}] ${m.content}`).join("\n---\n");
    const prompt = DREAM_PROMPTS.summarizeAbstract
      .replace("{memories}", numberedText);

    try {
      const response = await this.llmComplete(prompt, "abstract");
      const parsed = this.parseJson<{ summaries: Array<{ abstract: string; overview: string }> }>(response);

      if (parsed?.summaries) {
        return memories.map(m => {
          const idx = needSummary.indexOf(m);
          if (idx >= 0 && parsed.summaries[idx]) {
            return {
              ...m,
              abstract: clip(parsed.summaries[idx].abstract, 30) || clip(m.content, 30),
              overview: clip(parsed.summaries[idx].overview, 100) || clip(m.content, 100)
            };
          }
          return m;
        });
      }
    } catch (error) {
      console.error("[DreamingService] Failed to generate summaries:", error);
    }

    // 失败时返回原样
    return memories;
  }
}

/**
 * 摘要兜底：模型不守字数时先压空白，再尽量在标点处截断（不拦腰砍）。
 */
export function clip(text: string, max: number): string {
  const t = (text || "").trim().replace(/\s+/g, " ");
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const lastPunct = Math.max(
    cut.lastIndexOf("，"), cut.lastIndexOf("。"),
    cut.lastIndexOf("；"), cut.lastIndexOf(",")
  );
  return (lastPunct >= max * 0.6 ? cut.slice(0, lastPunct) : cut).trim();
}

/**
 * 对话流水账（USER:/ASSISTANT: 开头的整段对话，或 summarize prompt 产出的
 * 「[对话流水账] ...」摘要）不是可失效的「事实」。
 */
export function isConversationLog(content: string): boolean {
  const c = (content || "").trimStart().replace(/^[-*•]\s*/, "");
  if (/^\[对话流水账\]/.test(c)) return true;
  return /^(USER|用户|ASSISTANT|助手)\s*[:：]/.test(c);
}

/**
 * 余弦相似度：兼容 Float32Array（LanceDB 读回来的 embedding 实际是 Float32Array，
 * 只认 number[] 会静默算出错误结果）。
 */
function cosineArrayLike(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i], y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
