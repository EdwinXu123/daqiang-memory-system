/**
 * 外挂式记忆系统 - 主入口
 * 
 * 使用方式：
 * 
 * 1. 使用 MemorySystem 主类（推荐）：
 * ```typescript
 * import { createMemorySystem } from "./memory-system";
 * const memorySystem = await createMemorySystem();
 * await memorySystem.saveFragment({...});
 * const memories = await memorySystem.retrieve("查询", 10);
 * ```
 * 
 * 2. 使用底层模块（高级用法）：
 * ```typescript
 * import { MemoryStore, EmbeddingService, HybridRetrieval } from "./memory-system";
 * // 手动组装各个模块
 * ```
 */

// ===== 核心系统（推荐使用） =====
export { MemorySystem, createMemorySystem, getMemorySystem, resetMemorySystemSingleton } from "./system";
export type { MemorySystemStats, MemorySystemOptions } from "./system";

// ===== 数据层 =====
export { LanceDBClient, createLanceDBClient } from "./data/lancedb";
export { Memory, AddMemoryOptions } from "./data/memory";
export { MemoryStore } from "./data/memory-store";
export { FragmentStore, Fragment, AddFragmentOptions } from "./data/fragments";
export { FragmentSignalStore, FragmentSignal, AddSignalOptions } from "./data/fragment-signals";
export { SessionSummaryStore, SessionSummary, AddSessionSummaryOptions } from "./data/session-summary";
export { ArchiveStore, ArchivedMemory, AddArchiveOptions } from "./data/archive";
export { MemoryMDStore, HotMemory, MemoryMDConfig, createMemoryMDStore } from "./data/memory-md";

// 向量化层
export { EmbeddingService, createEmbeddingService, cosineSimilarity } from "./embedding";

// 检索层
export { HybridRetrieval, RetrievalOptions } from "./retrieval/hybrid";
export { MMRReranker, MMRRerankOptions } from "./retrieval/rerank";
export { BM25Retriever, BM25Config, createBM25Retriever } from "./retrieval/bm25";

// 做梦整理层
export { DreamingService, MemoryEntry, ConflictResolution } from "./dreaming/consolidate";
export { DreamLoop, DreamConfig, DreamResult } from "./dreaming/dreamloop";
export { SynapsePruner, PruneResult, PruneOptions } from "./dreaming/pruner";
export { DREAM_PROMPTS } from "./dreaming/prompts";
export { LLMClient, OpenClawLLM, createLLMClient } from "./dreaming/llm";

// 摘要层
export { SessionSummarizer, SummaryResult } from "./summarization/session-summarizer";

// 配置
export { Config, loadConfig, getConfig } from "./config";
