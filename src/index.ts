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
export { MemoryStore } from "./data/memory-store";
export type { Memory, AddMemoryOptions } from "./data/memory";
export { FragmentStore } from "./data/fragments";
export type { Fragment, AddFragmentOptions } from "./data/fragments";
export { FragmentSignalStore } from "./data/fragment-signals";
export type { FragmentSignal, AddSignalOptions } from "./data/fragment-signals";
export { ArchiveStore } from "./data/archive";
export type { ArchivedMemory, AddArchiveOptions } from "./data/archive";
export { MemoryMDStore, createMemoryMDStore } from "./data/memory-md";
export type { HotMemory, MemoryMDConfig } from "./data/memory-md";
export { ProfileStore } from "./data/profile";
export { EventStore } from "./data/event-store";

// 向量化层
export { EmbeddingService, createEmbeddingService, cosineSimilarity } from "./embedding";

// 检索层
export { HybridRetrieval } from "./retrieval/hybrid";
export type { RetrievalOptions } from "./retrieval/hybrid";
export { MMRReranker } from "./retrieval/rerank";
export type { MMRRerankOptions } from "./retrieval/rerank";
export { BM25Retriever, createBM25Retriever } from "./retrieval/bm25";
export type { BM25Config } from "./retrieval/bm25";

// 做梦整理层
export { DreamingService } from "./dreaming/consolidate";
export type { MemoryEntry, ConflictResolution } from "./dreaming/consolidate";
export { DreamLoop } from "./dreaming/dreamloop";
export type { DreamConfig, DreamResult } from "./dreaming/dreamloop";
export { SynapsePruner } from "./dreaming/pruner";
export type { PruneResult, PruneOptions } from "./dreaming/pruner";
export { DREAM_PROMPTS } from "./dreaming/prompts";
export { LLMClient, OpenClawLLM, createLLMClient } from "./dreaming/llm";

// 调度 / 维护 / 工具
export { CronScheduler, parseCron, getNextRunTime, PRESET_SCHEDULES } from "./cron/scheduler";
export { runMonthlyOptimize, OPTIMIZE_TABLES } from "./maintenance/optimize";
export type { OptimizeResult, TableOptimizeResult } from "./maintenance/optimize";
export { SafetyModule } from "./utils/safety";
export { DreamEventLogger } from "./utils/event-logger";

// 配置
export { loadConfig, getConfig, DEFAULT_CONFIG } from "./config";
export type { Config } from "./config";
