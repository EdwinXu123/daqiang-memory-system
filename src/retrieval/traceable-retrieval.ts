/**
 * Traceable Hybrid Retrieval - 带可观测性的混合检索
 * 
 * 在 HybridRetrieval 基础上增加 trace 功能
 */

import { HybridRetrieval, RetrievalOptions, MemoryWithSummary } from './hybrid';
import { TraceBuilder, RetrievalTrace, printTrace } from './trace';
import { IntentAnalyzer, IntentAnalysis } from './intent-analyzer';
import { LLMClient } from '../dreaming/llm';

export interface TraceableRetrievalOptions extends RetrievalOptions {
  enableTrace?: boolean;      // 是否输出 trace（纯观测，不影响检索结果）
  enableIntent?: boolean;     // 是否做意图分析（默认 false；与 trace 解耦，打开 trace 不再改变检索结果）
  printTrace?: boolean;       // 是否打印 trace（默认 false）
}

export class TraceableHybridRetrieval extends HybridRetrieval {
  private intentAnalyzer?: IntentAnalyzer;
  private enableTrace: boolean;
  private printTrace: boolean;
  /** 最近一次检索的 trace（ov search --trace 用） */
  private lastTrace: RetrievalTrace | null = null;

  constructor(
    memoryStore: import("../data/memory-store").MemoryStore,
    archiveStore: import("../data/archive").ArchiveStore,
    embeddingService: import("../embedding").EmbeddingService,
    memoryMDStore: import("../data/memory-md").MemoryMDStore,
    fragmentStore?: import("../data/fragments").FragmentStore,
    bm25Config?: any,
    llmClient?: LLMClient
  ) {
    super(memoryStore, archiveStore, embeddingService, memoryMDStore, fragmentStore, bm25Config);
    
    this.enableTrace = false;
    this.printTrace = false;
    
    if (llmClient) {
      this.intentAnalyzer = new IntentAnalyzer(llmClient);
    }
  }

  /**
   * 重写 retrieve 方法，增加意图分析和 trace
   */
  async retrieve(
    query: string, 
    options: TraceableRetrievalOptions = {}
  ): Promise<MemoryWithSummary[]> {
    const opts = { enableTrace: this.enableTrace, printTrace: this.printTrace, ...options };
    const trace = new TraceBuilder(query);

    try {
      // Step 1: 意图分析
      let typedQueries: Array<{ type: string; query: string }> = [{ type: 'all', query }];
      
      if (this.intentAnalyzer && (opts.enableIntent ?? false)) {
        await trace.timedStep('intent_analysis', async () => {
          const intent: IntentAnalysis = await this.intentAnalyzer!.analyze(query);
          typedQueries = intent.typedQueries.map(q => ({ type: q.type, query: q.query }));
          trace.step('intent_analysis', {
            intent: intent.intent,
            queryCount: typedQueries.length
          });
        });
      }

      // LLM 返回空数组时不能什么都不查：退回原始查询
      if (typedQueries.length === 0) {
        typedQueries = [{ type: 'all', query }];
      }

      // Step 2: 分别检索每种类型
      const allResults = new Map<string, MemoryWithSummary>();
      
      for (const tq of typedQueries) {
        await trace.timedStep(`search_${tq.type}`, async () => {
          const results = await super.retrieve(tq.query, {
            ...opts,
            target_type: tq.type === 'all' ? undefined : tq.type as any
          });
          
          for (const r of results) {
            // 同一 id 被多个类型命中时保留分数更高的那次，而不是最后写入的那次
            const prev = allResults.get(r.id);
            const rScore = (r as any).combinedScore ?? 0;
            const prevScore = (prev as any)?.combinedScore ?? 0;
            if (!prev || rScore > prevScore) {
              allResults.set(r.id, r);
            }
          }
          
          trace.step(`search_${tq.type}`, {
            count: results.length
          });
        });
      }

      // Step 3: 合并结果
      // 多类型检索是分别跑的，合并后必须统一排序，否则结果按类型成块而不是按相关性
      const results = Array.from(allResults.values()).sort(
        (a, b) => (((b as any).combinedScore ?? 0) - ((a as any).combinedScore ?? 0))
      );
      
      await trace.timedStep('merge_results', async () => {
        // 这里可以添加去重、重排序等逻辑
      });

      trace.step('complete', {
        totalResults: results.length
      });

      const traceResult = trace.finish(results.length);
      this.lastTrace = traceResult;
      
      if (opts.printTrace) {
        printTrace(traceResult);
      }

      return results;
    } catch (error) {
      trace.step('error', {
        error: (error as Error).message
      });
      
      const errorTrace = trace.finish(0);
      if (opts.printTrace) {
        printTrace(errorTrace);
      }
      
      throw error;
    }
  }

  /**
   * 获取上次检索的 trace
   */
  getLastTrace(): RetrievalTrace | null {
    return this.lastTrace;
  }
}
