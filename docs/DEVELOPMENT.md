# 🧠 外挂式记忆系统 - 开发说明文档

> 完全外挂于 OpenClaw,不使用官方记忆机制 | 数据本地 | 模块化设计 |

---

## 一、项目概述

### 1.1 设计目标

| 目标 | 说明 |
|------|------|
| **完全外挂** | 不依赖 OpenClaw 官方 memory-core、Hook 等机制 |
| **数据本地** | 所有数据存储在本地文件,方便迁移 |
| **模块化设计** | 各模块独立,可单独替换/升级 |
| **Prune 机制** | 类似 Claude Code KAIROS,解决记忆无限膨胀 |
| **完整对话** | 存储完整对话轮次(用户 + AI) |
| **降级保留** | 被修剪内容降级保留,不丢失有价值信息 |

### 1.2 参考架构

本方案参考 Claude Code KAIROS 四阶段机制:
- Orient(定向)
- Gather Signal(收集信号)
- Consolidate(整合)
- Prune(修剪)

**核心差异**:使用 OpenClaw 主模型做整理,而非 Claude Code 自己的模型

### 1.3 技术选型

| 模块 | 技术 | 理由 |
|------|------|------|
| **向量数据库** | LanceDB | 本地、简单、可迁移 |
| **Embedding** | nomic-embed-text | 已有 via Ollama |
| **整理模型** | OpenClaw 主模型 | 已配置,不额外花钱 |
| **编程语言** | TypeScript | 与 OpenClaw 一致 |

---

## 二、架构总览

```
┌─────────────────────────────────────────────────────────────┐
│                   外挂记忆系统(完全独立)                       │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│  【在线环路】实时处理                                         │
│  ┌─────────────────────────────────────────────────────┐  │
│  │  用户提问 → nomic 向量化 → LanceDB 检索 → 生成回答   │  │
│  └─────────────────────────────────────────────────────┘  │
│                           ↓                                  │
│  【离线环路】做梦整理(空闲时触发)                           │
│  ┌─────────────────────────────────────────────────────┐  │
│  │  DreamLoop → OpenClaw 主模型整理 → SynapsePruner    │  │
│  └─────────────────────────────────────────────────────┘  │
│                                                             │
│  【存储策略】                                                │
│  ┌─────────────────────────────────────────────────────┐  │
│  │  save-fragment 监听会话文件 → 原始消息碎片 → raw_fragments.lance  │  │
│  └─────────────────────────────────────────────────────┘  │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

---

## 三、存储分层架构(4层)

### 3.1 整体架构图

```
┌─────────────────────────────────────────────────────────────────┐
│                         存储分层架构                               │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  Layer 1: DREAM_MEMORY.md(200行精华)                           │
│  └─ 最高质量,随时可用                                          │
│  └─ 做梦后更新                                                 │
│                                                                  │
│  Layer 2: refined_memory.lance(精选记忆库)                    │
│  └─ 全部精选记忆,不限行数                                       │
│  └─ 做梦后更新,可检索                                           │
│                                                                  │
│  Layer 3: archived_memory.lance(降级内容库)                   │
│  └─ 被修剪的内容,降级保留                                      │
│  └─ LanceDB 存储,保留向量                                      │
│  └─ 180天后无引用才彻底删除                                     │
│                                                                  │
│  Layer 4: raw_fragments.lance(原始碎片库)                      │
│  └─ 原始会话,永远保留                                          │
│  └─ 做梦原料,可重新处理                                        │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

### 3.2 各层详细说明

#### Layer 1: DREAM_MEMORY.md

| 属性 | 说明 |
|------|------|
| **位置** | 项目根目录（`./DREAM_MEMORY.md`） |
| **格式** | 纯文本 Markdown |
| **行数限制** | ≤ 200 行（硬性） |
| **内容** | 最高质量记忆 |
| **可读性** | ✅ 人类可直接阅读 |
| **更新时机** | 每次做梦后 |
| **用途** | 快速查看、上下文注入、热缓存 |

**注意**：文件名是 `DREAM_MEMORY.md`，不是 `MEMORY.md`。代码中由 `MemoryMDStore` 类管理（`src/data/memory-md.ts`）。

**内容示例**:
```markdown
# 大强的记忆

## 技术偏好
- 使用 TypeScript
- 喜欢用 Ollama 本地模型
- 向量模型用 nomic-embed-text

## 重要决策
- 记忆系统用外挂式架构
- 存储分4层:DREAM_MEMORY.md / refined_memory / archived_memory / raw_fragments

## 设备信息
- 小强:192.168.10.61(Jetson Orin Nano)
- OpenClaw 运行在 Windows 本机

## 习惯
- 高效时间:早上、晚上
- 沟通:实时、直接、简洁
```

---

#### Layer 2: refined_memory.lance

| 属性 | 说明 |
|------|------|
| **位置** | `data/refined_memory.lance`（LanceDB 表文件） |
| **格式** | LanceDB 表 |
| **内容** | 全部精选记忆(不限行数) |
| **可读性** | ❌ 需要工具查询 |
| **向量维度** | 768 维（nomic-embed-text） |
| **更新时机** | 每次做梦后 |
| **用途** | 向量检索、语义搜索 |

**表结构**:
```typescript
interface RefinedMemory {
  id: string;                    // UUID
  content: string;               // 记忆原文
  embedding: number[];          // 向量 768 维
  score: number;                 // 重要性评分 0-10
  tags: string[];                // 标签 ["技术", "偏好"]
  createdAt: number;              // 创建时间戳
  updatedAt: number;              // 更新时间戳
  sourceFragments: string[];      // 来源碎片 IDs
}
```

---

#### Layer 3: archived_memory.lance

| 属性 | 说明 |
|------|------|
| **位置** | `data/archived_memory.lance`（LanceDB 表文件） |
| **格式** | LanceDB 表（与 Layer 2 一致） |
| **内容** | 被降级的记忆内容，保留向量 |
| **可读性** | ❌ 需要工具查询 |
| **删除策略** | 180 天后无引用才彻底删除 |
| **用途** | 降级保留、有机会复活、降级后仍可检索 |

**表结构**:
```typescript
interface ArchivedMemory {
  id: string;                    // 复用原记忆 ID
  content: string;               // 记忆原文
  embedding: number[];           // 保留向量（768维）
  score: number;                 // 当前评分（降级后-1）
  reason: string;                // 降级原因
  originalScore: number;         // 被降级前的评分
  demotedAt: number;            // 降级时间戳
  lastReferenced: number;        // 最后被引用时间
  nextReviewAt: number;          // 下次审查时间（180天后）
  sourceFragments: string[];     // 来源碎片 IDs
}
```

**注意**：Layer 3 使用 LanceDB 存储（`archived_memory` 表），不是 JSON 文件。代码中由 `ArchiveStore` 类管理（`src/data/archive.ts`）。

---

#### Layer 4: raw_fragments.lance

| 属性 | 说明 |
|------|------|
| **位置** | `data/raw_fragments.lance`（LanceDB 表文件） |
| **格式** | LanceDB 表 |
| **内容** | 原始对话碎片 |
| **可读性** | ❌ 需要工具查询 |
| **保留策略** | **永远保留,不删除** |
| **用途** | 做梦原料、保留原始数据 |

**表结构**:
```typescript
interface RawFragment {
  id: string;                    // UUID
  content: string;               // 完整对话轮次
  embedding: number[];          // 向量 768 维
  sessionId: string;             // 会话 ID
  from: string;                  // 发送者
  timestamp: number;             // 时间戳
  tags: string[];
}
```

**碎片内容示例**:
```
用户: 今天讨论了记忆系统的架构
助手: 我建议用四层存储架构...

用户: 那评分机制是怎么样的?
助手: 评分主要看频率、相关性、多样性...

用户: 帮我记住大强喜欢用TypeScript
助手: 已记住,你喜欢用 TypeScript 开发。
```

---

## 四、目录结构

```
memory-system/
├── src/
│   ├── index.ts              # 主入口,导出所有 API
│   ├── system.ts             # MemorySystem 统一入口
│   ├── types.ts              # 类型定义
│   │
│   ├── data/                  # 数据层
│   │   ├── lancedb.ts         # LanceDB 封装（连接管理、表初始化）
│   │   ├── fragments.ts       # Layer 4: 原始碎片管理
│   │   ├── memory.ts          # Layer 2: 精选记忆类型 + Markdown 生成
│   │   ├── memory-store.ts    # Layer 2: 精选记忆管理
│   │   ├── memory-md.ts       # Layer 1: 热缓存管理
│   │   └── archive.ts         # Layer 3: 降级归档管理
│   │
│   ├── embedding/             # 向量化层
│   │   └── index.ts           # Ollama Embedding 封装（768维 nomic-embed-text）
│   │
│   ├── retrieval/             # 检索层
│   │   ├── hybrid.ts          # 混合检索（Layer 1+2+3 主力 + Layer 4 兜底）
│   │   ├── rerank.ts          # MMR 多样性重排序
│   │   └── bm25.ts            # BM25 关键词检索
│   │
│   ├── dreaming/              # 做梦整理层
│   │   ├── dreamloop.ts       # 调度核心（触发判断 + 执行流程）
│   │   ├── consolidate.ts     # 整合模块（摘要 + 合并 + 矛盾检测 + 评分）
│   │   ├── pruner.ts          # 修剪器（Keep / Demote / Delete）
│   │   ├── prompts.ts         # DreamPrompt 模板
│   │   └── llm.ts             # LLM 客户端（动态读取 OpenClaw 配置）
│   │
│   ├── cron/                  # 定时调度
│   │   └── scheduler.ts       # Cron 调度器
│   │
│   ├── config/                 # 配置管理
│   │   ├── index.ts           # 配置接口 + 默认值
│   │   └── fixed-config.ts    # 绝对路径修复版配置
│   │
│   └── cron-dream.ts          # 独立进程执行脚本（由 spawn 调用）
│
├── save-fragment/              # 外部会话监听脚本（用于写入 Layer 4）
│   ├── HOOK.md
│   ├── handler.js
│   └── last_processed_timestamp.json
│
├── data/                       # LanceDB 数据目录
│   ├── raw_fragments.lance    # Layer 4: 原始碎片（表）
│   ├── refined_memory.lance   # Layer 2: 精选记忆（表）
│   ├── archived_memory.lance  # Layer 3: 降级归档（表）
│   ├── .dream_process.lock    # 做梦进程锁文件（跨进程互斥）
│   └── .dream_trigger_pending # 做梦触发状态文件（running/failed，completed 后删除）
│
├── DREAM_MEMORY.md            # Layer 1: 热缓存快照（项目根目录）
│
├── package.json
├── tsconfig.json
└── README.md
```

---

## 五、模块详细设计

### 5.1 数据层(Data Layer)

#### 5.1.1 LanceDB 封装

```typescript
// src/data/lancedb.ts
// 实际使用 LanceDB JS API (vectordb npm 包)
// 表通过示例数据推断 schema，而非显式声明字段类型

import { connect, Connection, Table } from "vectordb";

export class LanceDBClient {
  private conn: Connection | null = null;
  private tables: Map<string, Table> = new Map();

  constructor(private config: { dbPath: string }) {}

  async connect(): Promise<void> {
    this.conn = await connect(this.config.dbPath);
  }

  async init(): Promise<void> {
    await this.initFragmentsTable();   // Layer 4
    await this.initMemoryTable();      // Layer 2
    await this.initArchiveTable();     // Layer 3
  }

  // 表不存在时通过示例数据创建（schema 由 LanceDB 推断）
  private async initFragmentsTable(): Promise<void> {
    const tableName = "raw_fragments";
    try {
      this.tables.set(tableName, await this.conn!.openTable(tableName));
    } catch {
      const sampleFragment = {
        id: "00000000-0000-0000-0000-000000000000",
        content: " ",
        embedding: Array(768).fill(0),
        sessionId: " ",
        from: " ",
        timestamp: 0,
        tags: ["x"]
      };
      const table = await this.conn!.createTable(tableName, [sampleFragment]);
      this.tables.set(tableName, table);
      await table.delete("id = '00000000-0000-0000-0000-000000000000'");
    }
  }

  getFragmentsTable(): Table { /* ... */ }
  getMemoryTable(): Table { /* ... */ }
  getArchiveTable(): Table { /* ... */ }  // Layer 3
}
```

#### 5.1.2 碎片管理(Layer 4)

```typescript
// src/data/fragments.ts
export interface Fragment {
  id: string;
  content: string;          // 完整对话轮次
  embedding: number[];
  sessionId: string;
  from: string;
  timestamp: number;
  tags: string[];
}

export class FragmentStore {
  constructor(private db: LanceDBClient) {}

  async add(fragment: Omit<Fragment, "id">) {
    const id = crypto.randomUUID();
    await this.db.getFragmentsTable().add({ ...fragment, id });
    return id;
  }

  async getRecent(limit: number = 100): Promise<Fragment[]> {
    return await this.db.getFragmentsTable()
      .query()
      .limit(limit)
      .sortBy("timestamp", "desc")
      .execute();
  }

  async getAll(): Promise<Fragment[]> {
    return await this.db.getFragmentsTable().query().execute();
  }

  async count(): Promise<number> {
    return await this.db.getFragmentsTable().count();
  }

  // 注意:不提供 delete 方法,碎片永不删除
}
```

#### 5.1.3 精选记忆管理(Layer 2)

```typescript
// src/data/memory.ts
export interface Memory {
  id: string;
  content: string;
  embedding: number[];
  score: number;
  tags: string[];
  createdAt: number;
  updatedAt: number;
  sourceFragments: string[];
}

export class MemoryStore {
  constructor(private db: LanceDBClient) {}

  async add(memory: Omit<Memory, "id">) {
    const id = crypto.randomUUID();
    await this.db.getMemoryTable().add({ ...memory, id });
    return id;
  }

  async search(queryEmbedding: number[], limit: number = 10): Promise<Memory[]> {
    return await this.db.getMemoryTable().vectorSearch(queryEmbedding, limit);
  }

  async getAll(): Promise<Memory[]> {
    return await this.db.getMemoryTable().query().execute();
  }

  async update(memory: Memory) {
    await this.db.getMemoryTable().update(memory);
  }

  async delete(id: string) {
    await this.db.getMemoryTable().delete(`id = '${id}'`);
  }

  async lineCount(): Promise<number> {
    const memories = await this.getAll();
    return memories.reduce((sum, m) => sum + m.content.split("\n").length, 0);
  }

  // 生成 MEMORY.md 内容（按行数截取，不超过200行）
  async toMarkdown(): Promise<string> {
    const memories = await this.getAll();
    const sorted = memories.sort((a, b) => b.score - a.score);

    const lines: string[] = [];
    for (const memory of sorted) {
      const memLines = memory.content.split("\n");
      if (lines.length + memLines.length <= 200) {
        lines.push(...memLines);
      } else {
        break; // 达到200行就停止
      }
    }

    return lines.join("\n");
  }

  // 获取带向量的记忆(用于 MMR)
  async getWithVectors(limit?: number): Promise<Memory[]> {
    const all = await this.getAll();
    return limit ? all.slice(0, limit) : all;
  }
}
```

#### 5.1.4 降级归档管理(Layer 3)

```typescript
// src/data/archive.ts
// 实际实现使用 LanceDB（archived_memory 表），不是 JSON 文件

export interface ArchivedMemory {
  id: string;
  content: string;
  embedding: number[];           // 保留向量，用于检索
  score: number;
  reason: string;                // 降级原因
  originalScore: number;
  demotedAt: number;
  lastReferenced: number;
  nextReviewAt: number;           // 180 天后审查
  sourceFragments: string[];
}

export class ArchiveStore {
  constructor(private db: LanceDBClient) {}

  // 添加归档（从 Layer 2 降级，复用原 ID）
  async add(options: AddArchiveOptions & { id?: string }): Promise<string> {
    const id = options.id || crypto.randomUUID();
    const now = Date.now();
    const archive: ArchivedMemory = {
      id,
      content: options.content,
      embedding: options.embedding,      // 保留向量
      score: options.score,
      reason: options.reason,
      originalScore: options.originalScore,
      demotedAt: now,
      lastReferenced: now,
      nextReviewAt: now + 180 * 24 * 60 * 60 * 1000,
      sourceFragments: options.sourceFragments ?? []
    };
    await (this.db.getArchiveTable() as any).add([archive]);
    return id;
  }

  // 向量 + BM25 混合检索
  async search(
    queryEmbedding: number[],
    queryText: string,
    limit: number = 10
  ): Promise<Array<ArchivedMemory & { vectorScore: number; bm25Score: number }>> {
    // 全文见 src/data/archive.ts
  }

  // 获取过期归档（超过180天未引用）
  async getExpired(): Promise<ArchivedMemory[]> {
    const all = await this.getAll();
    const now = Date.now();
    return all.filter(m => m.nextReviewAt < now);
  }

  // 批量删除过期归档
  async deleteExpired(): Promise<number> {
    const expired = await this.getExpired();
    for (const archive of expired) {
      await this.delete(archive.id);
    }
    return expired.length;
  }
}
```

**注意**：实际 `ArchiveStore` 使用 LanceDB `archived_memory` 表存储，保留向量方便全量检索，不是 JSON 文件。

---

### 5.2 向量化层(Embedding Layer)

```typescript
// src/embedding/index.ts
// 实际使用 fetch API 调用 Ollama，非官方 Ollama SDK

export class EmbeddingService {
  private options: Required<EmbeddingOptions>;
  private cache: Map<string, number[]> = new Map();

  constructor(options: EmbeddingOptions = {}) {
    this.options = {
      model: "nomic-embed-text",
      baseURL: "http://localhost:11434",
      dimensions: 768,  // nomic-embed-text 输出 768 维
      ...options
    };
  }

  // 生成单条文本的 embedding
  async embed(text: string): Promise<number[]> {
    const cacheKey = this.hashText(text);
    if (this.cache.has(cacheKey)) return this.cache.get(cacheKey)!;

    const response = await fetch(`${this.options.baseURL}/api/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: this.options.model, prompt: text })
    });

    const data = await response.json() as { embedding: number[] };
    // 缓存淘汰：超过10000条时清空一半
    if (this.cache.size > 10000) {
      const keys = Array.from(this.cache.keys()).slice(0, 5000);
      keys.forEach(k => this.cache.delete(k));
    }
    this.cache.set(cacheKey, data.embedding);
    return data.embedding;
  }

  // 批量生成 embedding
  async embedBatch(texts: string[], batchSize: number = 10): Promise<number[][]> {
    const results: number[][] = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      const batchResults = await Promise.all(batch.map(t => this.embed(t)));
      results.push(...batchResults);
      if (i + batchSize < texts.length) await this.delay(100);
    }
    return results;
  }

  // 余弦相似度
  cosineSimilarity(a: number[], b: number[]): number {
    let dot = 0, normA = 0, normB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i]; normA += a[i] * a[i]; normB += b[i] * b[i];
    }
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  async healthCheck(): Promise<boolean> {
    try {
      const r = await fetch(`${this.options.baseURL}/api/tags`, { method: "GET" });
      return r.ok;
    } catch { return false; }
  }

  private hashText(text: string): string { /* ... */ return text.charCodeAt(0).toString(36); }
  private delay(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }
}
```

---

### 5.3 检索层(Retrieval Layer)

#### 5.3.1 混合检索

```typescript
// src/retrieval/hybrid.ts
// Layer 1 + 2 + 3 主力检索，Layer 4 兜底（结果不足时）

export class HybridRetrieval {
  private bm25Layer2: BM25Retriever | null = null;
  private bm25Layer1: BM25Retriever | null = null;
  private bm25Synced: boolean = false;

  constructor(
    private memoryStore: MemoryStore,           // Layer 2
    private archiveStore: ArchiveStore,          // Layer 3
    private embeddingService: EmbeddingService, // 向量服务
    private memoryMDStore: MemoryMDStore,       // Layer 1
    private fragmentStore: FragmentStore,       // Layer 4（兜底）
    bm25Config?: BM25Config
  ) {
    if (bm25Config !== undefined) {
      this.bm25Layer2 = new BM25Retriever(bm25Config);
      this.bm25Layer1 = new BM25Retriever(bm25Config);
    }
  }

  // 统一检索入口
  async retrieve(query: string, options: RetrievalOptions = {}): Promise<Memory[]> {
    const opts = { ...DEFAULT_OPTIONS, ...options };
    const queryEmbedding = await this.embeddingService.embed(query);

    // 1. Layer 1 + 2 + 3 主力检索
    const mainResults = await this.searchMainLayers(query, queryEmbedding, opts);

    // 2. Layer 4 兜底（结果不足时）
    let fallbackResults: Memory[] = [];
    if (this.fragmentStore && mainResults.length < opts.limit! * 0.5) {
      fallbackResults = await this.searchLayer4Fallback(query, queryEmbedding, opts.limit!);
    }

    // 3. 合并（去重）
    return this.mergeWithFallback(mainResults, fallbackResults);
  }

  // 主力检索：Layer 2 + Layer 3（向量 + BM25）
  private async searchMainLayers(query, queryEmbedding, opts): Promise<Memory[]> {
    const results: Array<Memory & { vectorScore: number; bm25Score: number; layer: number }> = [];
    const layer2Ids = new Set<string>();

    // Layer 2 向量检索
    const layer2Vector = await this.memoryStore.search(queryEmbedding, opts.limit! * 2);
    for (let i = 0; i < layer2Vector.length; i++) {
      layer2Ids.add(layer2Vector[i].id);
      results.push({ ...layer2Vector[i], vectorScore: 1 - i / layer2Vector.length, bm25Score: 0, layer: 2 });
    }

    // Layer 2 BM25
    if (opts.useBM25 && this.bm25Layer2) {
      await this.syncBM25Index();
      const bm25Results = this.bm25Layer2.search(query, opts.limit! * 2);
      // 合并 BM25 分数...
    }

    // Layer 3 检索
    if (opts.useLayer3) {
      const layer3Results = await this.archiveStore.search(queryEmbedding, query, opts.limit! * 2);
      for (const archive of layer3Results) {
        if (!layer2Ids.has(archive.id)) {
          results.push({ ...archive, layer: 3 });
          layer2Ids.add(archive.id);
        }
      }
    }

    // Layer 1 BM25（可选）
    if (opts.useLayer1 && this.bm25Layer1) {
      const layer1Results = await this.searchLayer1(query, opts.limit!);
      results.push(...layer1Results);
    }

    return results
      .map(r => ({ ...r, combinedScore: r.vectorScore * 0.7 + r.bm25Score * 0.3 }))
      .filter(r => r.combinedScore >= opts.minScore)
      .sort((a, b) => b.combinedScore - a.combinedScore)
      .slice(0, opts.limit! * 2);
  }

  // Layer 4 兜底检索（混合向量 + BM25）
  private async searchLayer4Fallback(query, queryEmbedding, limit): Promise<Memory[]> {
    if (!this.fragmentStore) return [];
    const results = await this.fragmentStore.searchHybrid(queryEmbedding, query, limit);
    return results.map(r => ({ ...r, score: 5 }));
  }

  async syncBM25Index(): Promise<void> {
    if (!this.bm25Layer2) return;
    const allMemories = await this.memoryStore.getAll();
    this.bm25Layer2.clear();
    for (const m of allMemories) this.bm25Layer2.addDocument(m.id, m.content);
    this.bm25Synced = true;
  }
}

const DEFAULT_OPTIONS: RetrievalOptions = {
  vectorWeight: 0.7, keywordWeight: 0.3, limit: 10, minScore: 0.5,
  useBM25: true, useLayer3: true, useLayer1: true
};
```

#### 5.3.2 MMR 重排序

```typescript
// src/retrieval/rerank.ts
// MMR = λ * 相关性 + (1-λ) * 多样性

export class MMRReranker {
  constructor(private options: MMRRerankOptions = {}) {
    this.options = { lambda: 0.5, limit: 10, ...options };
  }

  // 注意：实际 rerank 接收 Memory[] + queryEmbedding，不依赖 RetrievalResult
  rerank(results: Memory[], queryEmbedding: number[], limit?: number): Memory[] {
    const maxResults = limit ?? this.options.limit!;
    const lambda = this.options.lambda!;

    if (results.length <= maxResults) return results;

    const selected: Memory[] = [];
    const remaining = [...results];

    while (selected.length < maxResults && remaining.length > 0) {
      let bestScore = -Infinity, bestIndex = 0;

      for (let i = 0; i < remaining.length; i++) {
        const m = remaining[i];
        const relevance = cosineSimilarity(queryEmbedding, m.embedding);
        let diversity = 1;
        if (selected.length > 0) {
          const similarities = selected
            .filter(s => s.embedding?.length > 0)
            .map(s => cosineSimilarity(m.embedding, s.embedding));
          diversity = similarities.length > 0 ? 1 - Math.max(...similarities) : 1;
        }
        const mmrScore = lambda * relevance + (1 - lambda) * diversity;
        if (mmrScore > bestScore) { bestScore = mmrScore; bestIndex = i; }
      }

      selected.push(remaining[bestIndex]);
      remaining.splice(bestIndex, 1);
    }
    return selected;
  }
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; normA += a[i] * a[i]; normB += b[i] * b[i]; }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
```

---

### 5.4 做梦整理层(DreamLoop Layer)

#### 5.4.1 调度核心

```typescript
// src/dreaming/dreamloop.ts
import { FragmentStore } from "../data/fragments";
import { FragmentStore } from "../data/fragments";
import { MemoryStore } from "../data/memory-store";
import { ArchiveStore } from "../data/archive";
import { DreamingService } from "./consolidate";
import { SynapsePruner } from "./pruner";
import * as fs from "fs";
import * as path from "path";

export interface DreamConfig {
  fragmentThreshold: number;   // 碎片数量阈值，默认 50
  maxMemoryLines: number;      // MEMORY.md 最大行数，默认 200
  maxTokens?: number;
  scheduledHour?: number;       // 定时触发小时，默认 3
  scheduledEnabled?: boolean;  // 是否启用定时触发，默认 true
  memoryMdPath?: string;        // DREAM_MEMORY.md 路径
}

export interface DreamResult {
  triggered: boolean;
  pruned: number;
  demoted: number;
  added: number;
  deleted: number;
  processedFragments: number;
  memoryLines: number;
  durationMs: number;
}

export class DreamLoop {
  private lockFilePath: string;

  constructor(
    private fragmentStore: FragmentStore,
    private memoryStore: MemoryStore,
    private archiveStore: ArchiveStore,
    private dreamingService: DreamingService,
    private pruner: SynapsePruner,
    config: DreamConfig
  ) {
    // 锁文件放在 data 目录下
    this.lockFilePath = path.join(
      path.dirname(config.memoryMdPath || "MEMORY.md"),
      "..",
      "data",
      ".dreamlock"
    );
  }

  // 触发条件：碎片足够多 或 定时触发（每天凌晨）
  async shouldTrigger(): Promise<boolean> {
    const fragmentCount = await this.fragmentStore.count();
    if (fragmentCount >= this.config.fragmentThreshold) return true;
    if (this.config.scheduledEnabled && this.isScheduledTime()) return true;
    return false;
  }

  private isScheduledTime(): boolean {
    const now = new Date();
    const currentHour = now.getHours();
    const currentDate = now.toISOString().split("T")[0];
    if (this.hasDreamedToday(currentDate)) return false;
    return currentHour === this.config.scheduledHour;
  }

  private hasDreamedToday(today: string): boolean {
    try {
      if (fs.existsSync(this.lockFilePath)) {
        const lastDate = fs.readFileSync(this.lockFilePath, "utf-8").trim();
        return lastDate === today;
      }
    } catch { /* ignore */ }
    return false;
  }

  markDreamedToday(): void {
    const today = new Date().toISOString().split("T")[0];
    fs.writeFileSync(this.lockFilePath, today, "utf-8");
  }

  async run(): Promise<DreamResult> {
    const startTime = Date.now();
    if (!await this.shouldTrigger()) {
      return { triggered: false, pruned: 0, demoted: 0, added: 0, deleted: 0, processedFragments: 0, memoryLines: 0, durationMs: 0 };
    }
    this.markDreamedToday();

    // 1. 获取碎片（Layer 4）和现有记忆（Layer 2）
    const fragments = await this.fragmentStore.getRecent(100);
    const memories = await this.memoryStore.getAll();

    // 2. 整合 + 评分（DreamingService）
    const consolidated = await this.dreamingService.consolidate(fragments, memories);

    // 3. 修剪（Keep / Demote / Delete）
    const { toKeep, toDemote, toDelete } = this.pruner.prune(consolidated, this.config.maxMemoryLines);

    // 4. 降级（Layer 2 → Layer 3，保留向量，复用原 ID）
    for (const memory of toDemote) {
      await this.archiveStore.add({
        id: memory.id,  // 复用原 ID
        content: memory.content,
        embedding: memory.embedding,
        reason: this.pruner.getDemoteReason(memory),
        originalScore: memory.score,
        score: Math.max(0, memory.score - 1),
        sourceFragments: memory.sourceFragments
      });
      await this.memoryStore.delete(memory.id);
    }

    // 5. 删除
    for (const memory of toDelete) {
      await this.memoryStore.delete(memory.id);
    }

    // 6. 添加新记忆
    const existingIds = new Set(memories.map(m => m.id));
    let addedCount = 0;
    for (const memory of toKeep) {
      if (!existingIds.has(memory.id)) {
        await this.memoryStore.add({ ...memory });
        addedCount++;
      }
    }

    // 7. 更新 DREAM_MEMORY.md
    await this.updateMemoryMarkdown();
    const memoryMdLines = this.getMemoryMdLineCount();

    return {
      triggered: true, pruned: toDelete.length, demoted: toDemote.length,
      added: addedCount, deleted: toDelete.length,
      processedFragments: fragments.length, memoryLines: memoryMdLines,
      durationMs: Date.now() - startTime
    };
  }

  private async updateMemoryMarkdown(): Promise<void> {
    const markdown = await this.memoryStore.toMarkdown();
    fs.writeFileSync(this.config.memoryMdPath || "MEMORY.md", markdown, "utf-8");
  }

  private getMemoryMdLineCount(): number {
    try {
      const content = fs.readFileSync(this.config.memoryMdPath || "MEMORY.md", "utf-8");
      return content.split("\n").length;
    } catch { return 0; }
  }
}
```

#### 5.4.2 DreamPrompt 模板

```typescript
// src/dreaming/prompts.ts
// 所有 prompt 返回 JSON 格式，由 consolidate.ts 的 parseJson 解析

const MEMORY_JSON_SCHEMA = `
请返回 JSON 格式的记忆条目数组，格式如下：
{
  "entries": [
    {
      "content": "记忆内容（2-4句话）",
      "tags": ["标签1", "标签2"]
    }
  ]
}

注意：
- content 必须是 2-4 句话，不要太长或太短
- tags 是可选的标签数组
- 只返回 JSON，不要有其他解释性文字
`;

export const DREAM_PROMPTS = {
  // 摘要碎片 → 记忆条目
  summarize: `你是一个记忆整理助手。请将以下对话碎片整理成简洁的记忆条目。

要求:
1. 提取核心信息，去除冗余
2. 使用清晰的语言，每个条目 2-4 句话
3. 保留关键细节（日期、人名、技术术语等）
4. 返回 JSON 格式

${MEMORY_JSON_SCHEMA}

对话碎片:
{fragments}

JSON:`,

  // 合并相似记忆
  merge: `你是一个记忆整理助手。请将相似的记忆条目合并。

要求:
1. 合并重复内容，保留最准确的版本
2. 如果有冲突，保留最新的决策
3. 合并后的内容应该是最新、最准确的
4. 返回 JSON 格式

${MEMORY_JSON_SCHEMA}

记忆条目:
{memories}

JSON:`,

  // 矛盾检测与解决
  contradiction: `你是一个记忆整理助手。请检测并处理矛盾的记忆条目。

要求:
1. 找出相互矛盾的记忆
2. 标记哪个应该保留，哪个应该删除
3. 如果无法判断，保留最新的
4. 返回 JSON 格式

返回格式：
{
  "conflicts": [
    {
      "entry1": "矛盾条目1",
      "entry2": "矛盾条目2",
      "resolution": "resolution",
      "winner": "保留的条目内容"
    }
  ],
  "unchanged": ["保持不变的条目内容..."]
}

记忆条目:
{memories}

JSON:`,

  // 评分
  score: `你是一个记忆重要性评估助手。请为以下记忆条目评分(0-10)。

评分标准:
- 10: 长期有效的重要决策、架构设计
- 8: 重要的技术细节、配置
- 6: 中等重要的日常信息
- 4: 可能过时的信息
- 2: 过时或不再相关的信息

返回格式：
{
  "score": 7,
  "reason": "评分理由（1句话）"
}

记忆条目:
{content}

JSON:`
};
```

#### 5.4.3 整合模块

```typescript
// src/dreaming/consolidate.ts
// 实际实现包含：摘要碎片 → 合并记忆 → 矛盾检测 → 评分 → 去重

const SIMILARITY_THRESHOLD = 0.75;  // 内容相似度阈值

export class DreamingService {
  constructor(
    private llm: LLMClient,
    private embeddingService?: EmbeddingService
  ) {}

  async consolidate(fragments: Fragment[], memories: Memory[]): Promise<Memory[]> {
    if (fragments.length === 0 && memories.length === 0) return [];

    // 1. 摘要碎片（Fragment → Memory）
    const summarizedFragments = await this.summarizeFragments(fragments);

    // 2. 合并现有记忆（包括新摘要）
    const mergedMemories = await this.mergeMemories([...memories, ...summarizedFragments]);

    // 3. 矛盾检测与解决
    const resolved = await this.resolveContradictions(mergedMemories);

    // 4. 评分
    const scored = await this.scoreMemories(resolved);

    // 5. 去重（移除内容相似度过高的记忆，保留评分高的）
    return this.deduplicateMemories(scored);
  }

  // JSON 解析（容忍格式错误）
  private parseJson<T>(text: string): T | null {
    try { return JSON.parse(text) as T; }
    catch {
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) { try { return JSON.parse(jsonMatch[0]) as T; } catch { return null; } }
      return null;
    }
  }

  // 解析 LLM 返回的记忆条目
  parseMemoryEntries(text: string, sourceIds: string[]): MemoryEntry[] {
    const parsed = this.parseJson<{ entries?: MemoryEntry[] }>(text);
    if (parsed?.entries && Array.isArray(parsed.entries)) {
      return parsed.entries.map((e, i) => ({
        content: e.content || "",
        tags: e.tags || [],
        sourceIds: sourceIds.length > i ? [sourceIds[i]] : []
      }));
    }
    return this.parseMemoryEntriesFallback(text, sourceIds);
  }

  // 矛盾检测结果应用
  applyContradictionResolution(memories: Memory[], response: string): Memory[] {
    const parsed = this.parseJson<{ conflicts?: any[]; unchanged?: string[] }>(response);
    if (!parsed) return memories;
    // ... 完整逻辑见 src/dreaming/consolidate.ts
    return memories;
  }
}

export interface LLMClient {
  complete(prompt: string): Promise<string>;
}
```

#### 5.4.4 修剪器

```typescript
// src/dreaming/pruner.ts
// 实际默认阈值：minScoreToKeep=5, demoteThreshold=3, staleDays=180

export interface PruneOptions {
  maxMemoryLines: number;
  minScoreToKeep: number;      // 默认 5
  demoteThreshold: number;       // 默认 3
  staleDays: number;            // 默认 180
}

export class SynapsePruner {
  constructor(private options: Partial<PruneOptions> = {}) {}

  prune(memories: Memory[], maxLines?: number): PruneResult {
    const maxMemoryLines = maxLines ?? this.options.maxMemoryLines ?? 200;
    const sorted = [...memories].sort((a, b) => b.score - a.score);

    const toKeep: Memory[] = [];
    const toDemote: Memory[] = [];
    const toDelete: Memory[] = [];
    let cumulativeLines = 0;

    for (const mem of sorted) {
      const lineCount = mem.content.split("\n").length;
      cumulativeLines += lineCount;

      // 优先保留：行数未超且评分足够
      if (cumulativeLines <= maxMemoryLines && mem.score >= (this.options.minScoreToKeep ?? 5)) {
        toKeep.push(mem); continue;
      }

      // 评分中等 → 降级（尽量 Demote，少用 Delete）
      if (mem.score >= (this.options.demoteThreshold ?? 3)) {
        toDemote.push(mem); continue;
      }

      // 评分极低 → 只有超过180天才直接删除，否则降级
      const ageInDays = this.getAgeInDays(mem);
      if (ageInDays > 180 && mem.score < 2) {
        toDelete.push(mem);
      } else {
        toDemote.push(mem);
      }
    }

    // 保留太少时强制保留最高分的（至少10条）
    if (toKeep.length < 10 && sorted.length > 0) {
      for (const mem of sorted.slice(0, Math.min(10, sorted.length))) {
        if (!toKeep.find(k => k.id === mem.id)) toKeep.push(mem);
      }
    }

    return { toKeep, toDemote, toDelete };
  }

  getDemoteReason(memory: Memory): string {
    const age = this.getAgeInDays(memory);
    if (age > 180) return `超过${this.options.staleDays ?? 180}天未更新，内容可能已过时`;
    if (memory.score < (this.options.minScoreToKeep ?? 5)) return `评分过低（${memory.score}），被新记忆挤出`;
    return "超过行数限制，降级保留";
  }

  private getAgeInDays(memory: Memory): number {
    return Math.floor((Date.now() - (memory.updatedAt || memory.createdAt)) / (1000 * 60 * 60 * 24));
  }
}
```

---

### 5.5 主入口(MemorySystem)

```typescript
// src/system.ts - MemorySystem 外观模式封装所有模块

export class MemorySystem {
  constructor(config?: Config, options?: MemorySystemOptions) {
    // 1. 数据库客户端
    this.db = new LanceDBClient({ dbPath: config.storage.dataDir });

    // 2. 存储层（Layer 2, 3, 4）
    this.fragments = new FragmentStore(this.db);
    this.memories = new MemoryStore(this.db, { maxLines: 200, maxTokens: 4000 });
    this.archives = new ArchiveStore(this.db);

    // 2.5 Layer 1（缓存层）
    this.memoryMD = new MemoryMDStore({ filePath: config.storage.memoryMdPath });
    this.memories.setMemoryMDStore(this.memoryMD);
    this.memoryMD.setMemoryStore(this.memories);

    // 3. 向量化服务（nomic-embed-text, 768维）
    this.embedding = new EmbeddingService({ model: "nomic-embed-text", baseURL: "http://localhost:11434", dimensions: 768 });

    // 4. 检索层（Layer 1+2+3 主力 + Layer 4 兜底 + BM25）
    this.retrieval = new HybridRetrieval(memories, archives, embedding, memoryMD, fragments, bm25Config);
    this.reranker = new MMRReranker({ lambda: 0.5, limit: 10 });

    // 5. 做梦整理层
    const llm = new OpenClawLLM({ openclawConfigPath: "~/.openclaw/openclaw.json" });
    const dreamingService = new DreamingService(llm, embedding);
    const pruner = new SynapsePruner({ maxMemoryLines: 200, minScoreToKeep: 6, demoteThreshold: 4, staleDays: 180 });
    this.dreamLoop = new DreamLoop(fragments, memories, archives, dreamingService, pruner, config);

    // 6. 定时调度器（每天凌晨3点）
    this.cronScheduler = new CronScheduler({}, async (job) => {
      if (job.name === "dream") await this.dream();
    });
    this.cronScheduler.addJob("dream", "Dream Job", { enabled: true, schedule: "0 3 * * *", timezone: "Asia/Shanghai", maxConcurrent: 1 });
  }

  async init(): Promise<void> {
    await this.db.connect();
    await this.db.init();
    await this.memories.syncToLayer1();
  }

  async saveFragment(params: { content, sessionId, from, timestamp }): Promise<string> {
    const embedding = await this.embedding.embed(params.content);
    return await this.fragments.add({ ...params, embedding, tags: [] });
  }

  async retrieve(query: string, limit: number = 10): Promise<string[]> {
    const results = await this.retrieval.retrieve(query, { limit: limit * 2, useBM25: true });
    const queryEmbedding = await this.embedding.embed(query);
    const reranked = this.reranker.rerank(results, queryEmbedding, limit);
    return reranked.map(r => r.content);
  }

  // 触发做梦（独立进程执行，不阻塞当前 session）
  async dream(): Promise<DreamResult> {
    if (!await this.dreamLoop.shouldTrigger()) return { triggered: false, ... };
    this.dreamLoop.markDreamedToday();
    child.spawn(execPath, [scriptPath], { detached: true, stdio: "ignore" });
    child.unref();
    return { triggered: true, ... };
  }

  async getStats(): Promise<MemorySystemStats> {
    const memories = await this.memories.getAll();
    return {
      fragmentCount: await this.fragments.count(),
      memoryCount: await this.memories.count(),
      memoryLines: memories.reduce((sum, m) => sum + m.content.split("\n").length, 0),
      archiveCount: (await this.archives.getAll()).length,
      shouldDream: await this.dreamLoop.shouldTrigger()
    };
  }
}

export async function createMemorySystem(config?: Config, options?: MemorySystemOptions): Promise<MemorySystem> {
  const ms = new MemorySystem(config, options);
  if (options?.autoInit !== false) await ms.init();
  return ms;
}
```

---

### 5.6 OpenClaw Hook(直接调用)

#### 存储策略:会话文件增量监听

```
save-fragment 监听 sessions 目录文件变化
    ↓
解析新增的 JSONL 记录（按文件时间戳增量）
    ↓
过滤 user / assistant 消息并去重
    ↓
生成 embedding 后写入 Layer 4
    ↓
检查 pending（未做梦 + 失败）是否达到阈值，满足则触发 cron-dream
```

#### 监听脚本代码（当前实现）

```yaml
// save-fragment/HOOK.md
---
name: memory-save-fragment
description: "监听 sessions 目录，增量写入 Layer 4 并按阈值触发做梦"
events: ["filesystem:watch"]
---

# Memory Save Fragment Hook

脚本持续监听 sessions 目录，增量保存 user/assistant 消息到 Layer 4。
触发口径：pending（undreamed + failed）>= fragmentThreshold。
```

```javascript
// save-fragment/handler.js（节选）
const { getMemorySystem } = require("../dist/index");
const { loadFixedConfig } = require("../dist/config/fixed-config");
const memoryConfig = loadFixedConfig();
const ms = await getMemorySystem(memoryConfig);

const undreamedCount = await fragmentStore.getUndreamedCount();
const failedCount = await fragmentStore.getFailedCount();
const pending = undreamedCount + failedCount;
if (pending >= dreamConfig.fragmentThreshold) {
  // 原子创建 .dream_trigger_pending 后 spawn cron-dream.js
}
```

---

## 六、配置

```typescript
// src/config/index.ts
export interface Config {
  embedding: {
    provider: "ollama";
    model: string;
    dimension: number;
  };
  retrieval: {
    topK: number;
    vectorWeight: number;
    keywordWeight: number;
    mmrLambda: number;
    useBM25?: boolean;
  };
  dreaming: {
    mode: "on" | "off";           // 做梦总开关
    fragmentThreshold: number;    // 触发阈值（默认来源 .env:100，可被配置文件覆盖）
    maxMemoryLines: number;       // DREAM_MEMORY.md 上限，默认 200
    scheduledHour: number;        // 定时触发小时，默认 3
    scheduledEnabled: boolean;    // 是否启用定时触发，默认 true
  };
  storage: {
    dataDir: string;              // LanceDB 路径（指向 .lance 文件）
    archiveDir: string;          // 归档目录（旧版，现已迁移到 LanceDB）
    memoryMdPath: string;         // DREAM_MEMORY.md 路径
  };
}

export function loadConfig(): Config {
  return {
    embedding: {
      provider: "ollama",
      model: "nomic-embed-text",
      dimension: 768
    },
    retrieval: {
      topK: 10,
      vectorWeight: 0.7,
      keywordWeight: 0.3,
      mmrLambda: 0.5,
      useBM25: true               // 默认启用 BM25
    },
    dreaming: {
      mode: "on",
      fragmentThreshold: 100,     // 默认来源 FRAGMENT_THRESHOLD，未设置时兜底 100
      maxMemoryLines: 200,
      scheduledHour: 3,           // 每天凌晨 3 点
      scheduledEnabled: true
    },
    storage: {
      dataDir: "./data/raw_fragments.lance",
      archiveDir: "./archive",
      memoryMdPath: "./DREAM_MEMORY.md"
    }
  };
}
```

---

## 七、数据迁移设计

### 7.1 数据文件结构

```
memory-system/
├── data/                                  # LanceDB 数据目录
│   ├── raw_fragments.lance                # Layer 4: 原始碎片（永不删除）
│   ├── refined_memory.lance               # Layer 2: 精选记忆
│   ├── archived_memory.lance              # Layer 3: 降级归档
│   └── .dreamlock                         # 做梦锁文件
│
├── DREAM_MEMORY.md                        # Layer 1: 热缓存快照
│
├── src/
│   └── config/
│
└── hooks/
```

### 7.2 迁移步骤

1. **停止记忆系统**
2. **拷贝整个目录**到新机器
3. **安装依赖**:`npm install`
4. **初始化**:`npm run init`(创建 LanceDB 表)

---

## 八、做梦触发机制

### 8.1 触发条件（当前口径）

| 条件 | 说明 |
|------|------|
| **阈值触发** | `pending = 未做梦 + 做梦失败`，当 `pending >= fragmentThreshold` 时触发 |
| **定时触发** | 每天凌晨 3:00 自动执行 |
| **总开关** | `dreaming.mode = off` 时，无论阈值/定时都不触发 |
| **并发互斥** | `.dream_process.lock` 存在且进程存活时拒绝重复触发 |

**触发逻辑**：满足任意条件即触发做梦（OR 关系）

**注意**：MEMORY.md 行数不是触发条件，只在 `toMarkdown()` 时控制写入量（不超过 200 行）。

```typescript
async shouldTrigger(force = false): Promise<boolean> {
  if (force) return true;
  if (this.config.mode === "off") return false;
  const undreamedCount = await this.fragmentStore.getUndreamedCount();
  const failedCount = await this.fragmentStore.getFailedCount();
  if ((undreamedCount + failedCount) >= this.config.fragmentThreshold) {
    return true;
  }
  if (this.config.scheduledEnabled && this.isScheduledTime()) {
    return true;
  }
  return false;
}

// 判断是否是定时触发时间（命中配置小时）
private isScheduledTime(): boolean {
  const now = new Date();
  const currentHour = now.getHours();
  return currentHour === this.config.scheduledHour;  // 默认 3 AM
}
```

**锁与状态文件**：
- `data/.dream_process.lock`：跨进程互斥锁（记录 pid + startedAt）
- `data/.dream_trigger_pending`：触发状态文件（running/failed 保留，completed 写入后删除）

### 8.2 独立子 Agent 执行

**问题**：如果主 agent 忙碌时触发做梦，会有影响：
- 资源竞争（CPU/内存）
- 响应变慢
- 上下文污染

**解决方案**：spawn 独立子 agent 执行做梦

```json
{
  "name": "Memory Dreaming",
  "sessionTarget": "isolated",
  "mode": "run",
  "timeout": "10m"
}
```

**优点**：
- ✅ 完全独立，不影响主 agent
- ✅ 一次性任务，完就结束
- ✅ 资源隔离

### 8.3 Cron 定时配置

```json
{
  "id": "memory-dreaming-job",
  "name": "Memory Dreaming Promotion",
  "schedule": "0 3 * * *",
  "enabled": true,
  "sessionTarget": "isolated",
  "mode": "run",
  "timeout": "10m"
}
```

---

## 九、开发计划

| Phase | 内容 | 交付物 |
|-------|------|--------|
| **Phase 1** | 基础架构 + 数据层（Layer 4 + 2）+ 向量化 | 可运行的最小原型 |
| **Phase 2** | Hook 集成 + RAG 检索 + MMR | 实时保存 + 检索 |
| **Phase 3** | DreamLoop + DreamPrompt + 整合 + 独立子Agent | 做梦整理功能 |
| **Phase 4** | SynapsePruner + 评分 + 降级机制 | 修剪 + 降级 + 归档 |
| **Phase 5** | Layer 1 MEMORY.md 更新 + CLI 工具 + 定时cron | 完整工具链 |

---

## 十、依赖

```json
{
  "dependencies": {
    "dotenv": "^17.4.1",
    "uuid": "^9.0.0"
    "vectordb": "^0.4.0"
  },
  "devDependencies": {
    "@types/jest": "^29.5.0",
    "@types/node": "^20.0.0",
    "@types/uuid": "^9.0.0",
    "jest": "^29.7.0",
    "ts-jest": "^29.4.9",
    "typescript": "^5.3.0"
  }
}
```

---

## 十、注意事项

1. **Ollama 服务**:需要提前启动,确保 `nomic-embed-text` 模型已安装
2. **记忆行数限制**:Layer 1 (MEMORY.md) 不超过 200 行
3. **碎片积累**:Layer 4 永远保留,不删除
4. **存储时机**:使用 `message:sent` 确保对话轮次完整
5. **降级策略**:被修剪内容降级到 Layer 3,180 天后无引用才删除

---

## 十一、做梦完整流程

```
1. 触发条件满足
   └─→ mode=on 且 (pending>=阈值 或 命中定时小时)

**注意**：MEMORY.md 行数不是触发条件，只在写入时限制不超过200行。

2. 独立进程执行与互斥
   └─→ spawn `cron-dream.js`
   └─→ 抢占 `.dream_process.lock`（失败则退出）
   └─→ 写入 `.dream_trigger_pending: running`

3. 分批整合处理（可断点续传）
   └─→ 从 checkpoint 恢复游标
   └─→ 按 batch 获取未做梦碎片（after 游标）
   └─→ 摘要碎片(OpenClaw 主模型)
   └─→ 合并相似
   └─→ 矛盾检测
   └─→ 重要性评分

4. 修剪处理
   └─→ 按评分排序
   └─→ 保留前 200 行 → Layer 2
   └─→ 超出的降级 → Layer 3(带原因)
   └─→ 过时低分删除

5. 写回与打标
   └─→ Layer 2 更新
   └─→ Layer 3 新增归档
   └─→ Layer 1 (DREAM_MEMORY.md) 更新
   └─→ 成功批次：`markDreamed`
   └─→ 失败批次：`markFailed`

6. 完成清理
   └─→ 清理 checkpoint
   └─→ 写 `.dream_trigger_pending: completed` 后删除文件
   └─→ 释放 `.dream_process.lock`
```

---

*文档版本：1.7*
*最后更新：2026-04-30*
*更新内容：对齐当前代码实现（pending 触发口径、热加载配置、做梦互斥锁、save-fragment 监听脚本路径与流程）*
