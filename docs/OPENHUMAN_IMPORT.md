# 大强记忆借鉴 OpenHuman 改造方案

> 本文档详细描述如何将 OpenHuman 记忆系统的优秀特性借鉴到大强记忆中。
>
> 最后更新: 2026-05-21

---

## 一、改造目标总览

### 1.1 需要新增的模块

| 序号 | 模块名称 | 文件路径 | 借鉴自 | 核心功能 |
|------|---------|---------|--------|---------|
| 1 | 知识图谱 | `src/data/graph.ts` | OpenHuman `graph.rs` | 三元组存储 + 多跳推理 |
| 2 | 用户画像 | `src/data/profile.ts` | OpenHuman `profile.rs` | Facet 累积 + 稳定性检测 |
| 3 | 事件存储 | `src/data/event-store.ts` | OpenHuman `events.rs` | 事件持久化 |
| 4 | 事件提取器 | `src/dreaming/event-extractor.ts` | OpenHuman `events.rs` | 启发式 + LLM 事件提取 |
| 5 | 对话分段器 | `src/dreaming/segmenter.ts` | OpenHuman `segments.rs` | 边界检测 + Segment 状态机 |
| 6 | 对话分段存储 | `src/data/segment-store.ts` | OpenHuman `segments.rs` | Segment 持久化 |
| 7 | 安全脱敏 | `src/utils/safety.ts` | OpenHuman `safety/` | Secret 检测 + 自动脱敏 |

### 1.2 需要修改的文件

| 序号 | 文件路径 | 修改内容 |
|------|---------|---------|
| 1 | `src/data/memory.ts` | 添加 `graphRelationIds` 字段 |
| 2 | `src/system.ts` | 初始化新模块 |
| 3 | `src/dreaming/consolidate.ts` | 集成事件提取 + 画像提取 |
| 4 | `src/retrieval/hybrid.ts` | 加入图谱检索 + Profile context |
| 5 | `src/index.ts` | 导出新模块 |
| 6 | `src/data/lancedb.ts` | 添加 Graph/Event/Segment 表初始化 |

### 1.3 七个新模块的作用与功能

| # | 模块 | 作用 | 具体能实现什么 |
|---|------|------|--------------|
| 1 | **SafetyModule** | 安全脱敏 | 自动检测并脱敏 API key、Token、密码等敏感信息，防止泄露到记忆。所有写入记忆的操作前都过一遍安全检查 |
| 2 | **GraphStore** | 知识图谱 | 存储三元组关系 (主体-谓词-客体)，支持多跳推理查询。例如："我用什么技术栈"、"A 和 B 是什么关系"这类扁平记忆无法回答的问题 |
| 3 | **ProfileStore** | 用户画像 | 集中管理用户偏好、技能、角色等信息，支持 stability 检测（置信度随 evidence 累积提高），支持用户手动 pinned/forgotten |
| 4 | **EventStore** | 事件持久化 | 将提取的事件存入数据库，支持按类型/时间段查询。如："我之前做的所有决定"、"我承诺过什么" |
| 5 | **EventExtractor** | 事件提取 | 从对话中自动提取决定(fact)、决策(decision)、承诺(commitment)、偏好(preference)、问题(question)、预见(foresight)六类事件，支持启发式 + LLM 两种模式 |
| 6 | **ConversationSegmenter** | 对话分段 | 自动检测对话边界（时间 gap / embedding 漂移 / 显式标记 / 轮次上限），将扁平的时间序列对话分成 coherent segments，支持 timeline 查询 |
| 7 | **SegmentStore** | 分段存储 | 持久化 segment 元数据，支持 segment summary，自动关联相关事件和图谱关系 |

#### 核心价值总结

```
┌─────────────────────────────────────────────────────────────────────┐
│                        改造能解决什么问题？                           │
├─────────────────────────────────────────────────────────────────────┤
│  原来：只有扁平的记忆条目（Fragment → Memory）                        │
│                                                                     │
│  改造后：                                                           │
│  ┌─────────┐    ┌─────────┐    ┌─────────┐    ┌─────────┐        │
│  │Fragment │───▶│ Memory  │───▶│ Graph   │    │Profile  │        │
│  │(原始)   │    │(精选)   │    │(关系)   │    │(画像)   │        │
│  └─────────┘    └─────────┘    └─────────┘    └─────────┘        │
│       │              │              │              │              │
│       ▼              ▼              ▼              ▼              │
│  ┌─────────┐    ┌─────────┐    ┌─────────┐    ┌─────────┐        │
│  │Segment  │───▶│ Event   │───▶│ 检索融合 │    │ 检索融合 │        │
│  │(分段)   │    │(事件)   │    │(混合查询)│    │(上下文)  │        │
│  └─────────┘    └─────────┘    └─────────┘    └─────────┘        │
├─────────────────────────────────────────────────────────────────────┤
│  SafetyModule ─── 安全保障，防止 secret 泄露                         │
└─────────────────────────────────────────────────────────────────────┘
```

---

## 二、详细方案

---

### 模块 1: 知识图谱 (GraphStore)

#### 2.1.1 文件信息

| 属性 | 值 |
|------|-----|
| 新建文件 | `src/data/graph.ts` |
| 行数预估 | ~500 行 |
| 依赖 | LanceDBClient |
| 测试文件 | `src/data/graph.test.ts` |

#### 2.1.2 具体改什么

```typescript
// src/data/graph.ts

// 1. 类型定义
export type EntityType = 
  | "person" | "project" | "technology" | "decision"
  | "preference" | "location" | "organization" | "concept";

export interface GraphRelation {
  id: string;
  namespace: string;
  subject: string;
  subjectType: EntityType;
  predicate: string;
  object: string;
  objectType: EntityType;
  attrs: Record<string, any>;  // evidence_count, source_doc_ids, chunk_ids
  embedding: number[];
  confidence: number;
  createdAt: number;
  updatedAt: number;
}

// 2. 核心方法
export class GraphStore {
  async addRelation(options: AddRelationOptions): Promise<string>
  async addRelationsBatch(relations: AddRelationOptions[]): Promise<string[]>
  async query(options: QueryOptions): Promise<GraphRelation[]>
  async directRelations(subject: string, predicate?: string): Promise<GraphRelation[]>
  async multiHopQuery(startSubject: string, chains: string[][]): Promise<GraphRelation[][]>
  async getEntityRelations(entity: string): Promise<GraphRelation[]>
  async deleteRelation(id: string): Promise<void>
  async count(): Promise<number>
}

// 3. 谓词常量
export const PREDICATE_TYPES = {
  OWNS: "OWNS",
  WORKS_FOR: "WORKS_FOR",
  LOCATED_IN: "LOCATED_IN",
  USES: "USES",
  PREFERS: "PREFERS",
  DECIDED: "DECIDED",
  COMMITTED: "COMMITTED",
  RELATED_TO: "RELATED_TO",
} as const;
```

#### 2.1.3 为什么要改

1. **当前问题**: 大强记忆只有平铺的记忆条目，没有知识之间的关联结构
2. **解决效果**: 可以表达"A 使用 B"、"我是 C 的作者"这类关系
3. **检索增强**: 支持"我用什么技术栈"这类多跳查询

#### 2.1.4 原因是什么

OpenHuman 的 `graph.rs` 实现了完整的三元组知识图谱，支持：
- 命名空间隔离
- 属性合并 (evidence_count 累积)
- 多跳关系推理
- 与文档的双向关联

#### 2.1.5 有什么隐患

| 隐患 | 影响 | 缓解措施 |
|------|------|---------|
| 存储膨胀 | Graph 记录可能比 Memory 还多 | 添加 TTL，定期删除低置信度关系 |
| 嵌入向量成本 | 每条关系都生成 1024 维向量 | 用 subject/object 的 embedding 组合代替独立生成 |
| 实体消歧 | 同一个实体不同表述难以合并 | 第一版先不做消歧，用字符串匹配 |
| 复杂度增加 | 与 Memory 的边界模糊 | Graph 是 Memory 的补充，不做独立检索入口 |

#### 2.1.6 实施步骤

```
Step 1: 创建 GraphStore 类框架 (0.5h)
  - 定义类型和常量
  - 实现基础 CRUD

Step 2: 实现 addRelation 的 upsert 逻辑 (1h)
  - ON CONFLICT 时合并 attrs
  - evidence_count 累积

Step 3: 实现多跳查询 (1h)
  - 直接关系查询
  - multiHopQuery 链式推理

Step 4: LanceDB Schema 集成 (0.5h)
  - 在 lancedb.ts 添加 graph 表初始化

Step 5: 与 Memory 关联 (0.5h)
  - Memory.graphRelationIds
  - 写入时自动建立关联

Step 6: 测试 (1h)
```

---

### 模块 2: 用户画像 (ProfileStore)

#### 2.2.1 文件信息

| 属性 | 值 |
|------|-----|
| 新建文件 | `src/data/profile.ts` |
| 行数预估 | ~400 行 |
| 依赖 | LanceDBClient, LLMClient |
| 测试文件 | `src/data/profile.test.ts` |

#### 2.2.2 具体改什么

```typescript
// src/data/profile.ts

// 1. Facet 类型
export type FacetType = "preference" | "skill" | "role" | "personality" | "context";
export type FacetState = "active" | "provisional" | "candidate" | "dropped";
export type UserState = "auto" | "pinned" | "forgotten";

export interface ProfileFacet {
  id: string;
  facetType: FacetType;
  key: string;           // e.g., "skill/rust", "preference/code-style"
  value: string;
  confidence: number;
  evidenceCount: number;
  stability: number;   // 0-1，越高越稳定
  state: FacetState;
  userState: UserState;
  class?: string;       // style/identity/tooling/veto/goal/channel
  cueFamilies?: Record<string, number>;
  sourceSegmentIds?: string[];
  firstSeenAt: number;
  lastSeenAt: number;
}

// 2. 核心方法
export class ProfileStore {
  async upsert(options: UpsertFacetOptions): Promise<void>
  async upsertBatch(facets: UpsertFacetOptions[]): Promise<void>
  async getByType(facetType: FacetType): Promise<ProfileFacet[]>
  async getActive(): Promise<ProfileFacet[]>
  async getAll(): Promise<ProfileFacet[]>
  async getByKey(key: string): Promise<ProfileFacet | null>
  async setUserState(key: string, userState: UserState): Promise<void>
  async pruneBelowStability(threshold: number): Promise<number>
  renderContext(facets: ProfileFacet[]): string
  async extractFacetsFromMemory(memory: Memory): Promise<UpsertFacetOptions[]>
}

// 3. Key 命名规范
const FACET_KEY_PREFIXES = {
  preference: "preference/",
  skill: "skill/",
  role: "role/",
  personality: "personality/",
  context: "context/",
};
```

#### 2.2.3 为什么要改

1. **当前问题**: 偏好、技能等信息分散在 Memory 中，难以系统化
2. **解决效果**: 集中管理用户画像，支持 stability 检测
3. **应用场景**: 对话时自动加载 user profile，提供个性化上下文

#### 2.2.4 原因是什么

OpenHuman 的 `profile.rs` 实现了：
- Facet 累积 (evidence_count)
- 稳定性检测 (stability score)
- 用户控制 (pinned/forgotten)
- 分类 (style/identity/tooling...)

#### 2.2.5 有什么隐患

| 隐患 | 影响 | 缓解措施 |
|------|------|---------|
| LLM 调用成本 | extractFacetsFromMemory 需要调用 LLM | 第一版先只用启发式提取 |
| Facet 膨胀 | 大量低价值 Facet 污染 | 设置 stability 阈值，低于阈值自动删除 |
| 与 Memory 重复 | 同一信息存两处 | Facet 是 Memory 的补充，Memory 仍是主存储 |
| 复杂度 | 需要理解 Facet 的状态机 | 提供 renderContext() 统一输出格式 |

#### 2.2.6 实施步骤

```
Step 1: 创建 ProfileStore 框架 (0.5h)
  - 定义类型和常量
  - 实现基础 CRUD

Step 2: 实现 upsert 逻辑 (1h)
  - 存在则 evidence_count++
  - 置信度更高时覆盖 value

Step 3: 实现 stability 计算 (1h)
  - 基于 evidence_count 和时间跨度
  - pruneBelowStability 清理

Step 4: 实现 renderContext (0.5h)
  - 输出 Markdown 格式的用户画像

Step 5: 实现 extractFacetsFromMemory (1h)
  - 启发式提取 key patterns
  - 可选 LLM 增强 (Phase 2)

Step 6: 与 consolidate 集成 (0.5h)
```

---

### 模块 3: 事件提取器 (EventExtractor)

#### 2.3.1 文件信息

| 属性 | 值 |
|------|-----|
| 新建文件 | `src/dreaming/event-extractor.ts` |
| 行数预估 | ~300 行 |
| 依赖 | LLMClient (可选) |
| 测试文件 | `src/dreaming/event-extractor.test.ts` |

#### 2.3.2 具体改什么

```typescript
// src/dreaming/event-extractor.ts

// 1. 事件类型
export type EventType = "fact" | "decision" | "commitment" | "preference" | "question" | "foresight";

export interface ExtractedEvent {
  id: string;
  eventType: EventType;
  content: string;
  subject?: string;
  timestampRef?: string;
  confidence: number;
  sourceFragmentIds: string[];
  createdAt: number;
}

// 2. 启发式模式
const EVENT_PATTERNS = {
  fact: [
    "i'm based in", "i live in", "i work at", "my name is",
    "i'm a", "my role is", "i've been", "i'm from",
  ],
  decision: [
    "let's go with", "i've decided", "we decided", "we agreed",
    "the decision is", "going with", "we'll use", "chosen to",
  ],
  commitment: [
    "by friday", "by monday", "by tomorrow", "by next week",
    "deadline is", "i will", "i'll do", "i promise",
  ],
  preference: [
    "i prefer", "i like", "i love", "i hate", "my favorite",
    "i usually", "i'm used to",
  ],
  question: [
    "how do i", "how can i", "what's the best", "which one",
  ],
  foresight: [
    "i think will", "probably going to", "might need to",
  ],
};

// 3. 核心方法
export class EventExtractor {
  extractHeuristic(text: string): ExtractedEvent[]
  async extractWithLLM(text: string, llm: LLMClient): Promise<ExtractedEvent[]>
  async extractFromFragments(fragments: Fragment[]): Promise<ExtractedEvent[]>
  filterByType(events: ExtractedEvent[], type: EventType): ExtractedEvent[]
  renderEvents(events: ExtractedEvent[]): string
}
```

#### 2.3.3 为什么要改

1. **当前问题**: Memory 只是原始对话的压缩，没有提取关键事件
2. **解决效果**: 自动从对话中提取决定、承诺、偏好等
3. **应用场景**: 快速回顾"我之前决定用什么技术"

#### 2.3.4 原因是什么

OpenHuman 的 `events.rs` 实现了：
- 两层提取 (启发式 + LLM)
- 事件持久化到 `event_log` 表
- 与 Segment 关联

#### 2.3.5 有什么隐患

| 隐患 | 影响 | 缓解措施 |
|------|------|---------|
| 误提取 | 模式匹配可能不准确 | 第一版只做启发式，不开 LLM |
| 重复提取 | 同一事件可能提取多次 | EventStore 去重 (eventType + content hash) |
| 事件爆炸 | 大量低价值事件 | 只提取 confidence > 0.7 的 |

#### 2.3.6 实施步骤

```
Step 1: 创建 EventExtractor 框架 (0.5h)
  - 定义类型和常量
  - 实现 extractHeuristic

Step 2: 实现 EventStore (0.5h)
  - 事件持久化
  - 去重逻辑

Step 3: 实现 extractFromFragments (1h)
  - 遍历 Fragment
  - 调用 extractHeuristic
  - 写入 EventStore

Step 4: 实现 renderEvents (0.5h)
  - 输出 Markdown 格式

Step 5: 与 DreamLoop 集成 (0.5h)
  - 在 consolidate 前/后调用
```

---

### 模块 4: 对话分段器 (ConversationSegmenter)

#### 2.4.1 文件信息

| 属性 | 值 |
|------|-----|
| 新建文件 | `src/dreaming/segmenter.ts` |
| 行数预估 | ~350 行 |
| 依赖 | EmbeddingService |
| 测试文件 | `src/dreaming/segmenter.test.ts` |

#### 2.4.2 具体改什么

```typescript
// src/dreaming/segmenter.ts

// 1. Segment 状态
export type SegmentStatus = "open" | "closed" | "summarised";

export interface ConversationSegment {
  id: string;
  sessionId: string;
  namespace: string;
  startFragmentId: string;
  endFragmentId: string | null;
  startTimestamp: number;
  endTimestamp: number | null;
  turnCount: number;
  summary: string | null;
  topicKeywords: string[];
  status: SegmentStatus;
  createdAt: number;
  updatedAt: number;
}

// 2. 边界检测
export interface BoundaryDecision {
  type: "continue" | "boundary";
  reason?: "time_gap" | "embedding_drift" | "explicit_marker" | "turn_count_exceeded";
}

export interface SegmentConfig {
  maxTimeGapSecs: number;       // 默认 600 (10分钟)
  minCosineSimilarity: number; // 默认 0.4
  maxTurnsPerSegment: number; // 默认 20
}

// 3. 核心方法
export class ConversationSegmenter {
  detectBoundary(
    currentSegment: ConversationSegment | null,
    newTurn: { content: string; timestamp: number; embedding?: number[] }
  ): BoundaryDecision

  async createSegment(...): Promise<ConversationSegment>
  async appendToSegment(...): Promise<void>
  async closeSegment(segmentId: string): Promise<void>
  async setSummary(segmentId: string, summary: string): Promise<void>
  async getOpenSegment(sessionId: string): Promise<ConversationSegment | null>
  async getSegmentFragments(segmentId: string): Promise<Fragment[]>
  async segmentFragments(fragments: Fragment[]): Promise<ConversationSegment[]>
}

// 4. 话题切换标记
const TOPIC_CHANGE_MARKERS = [
  "now let's", "switching to", "different topic",
  "moving on to", "let's move on", "new question",
  "on another note", "by the way", "btw",
];
```

#### 2.4.3 为什么要改

1. **当前问题**: Fragment 是扁平的时间序列，没有结构
2. **解决效果**: 自动将对话分成 coherent segments
3. **应用场景**: 提取 segment summary，支持 timeline 查询

#### 2.4.4 原因是什么

OpenHuman 的 `segments.rs` 实现了：
- 四种边界检测 (时间gap、embedding漂移、显式标记、轮次上限)
- Segment 状态机 (open → closed → summarised)
- 与 Event 关联

#### 2.4.5 有什么隐患

| 隐患 | 影响 | 缓解措施 |
|------|------|---------|
| 边界不准 | 误判导致 segment 不连贯 | 第一版先用简单规则，逐步优化 |
| 存储增加 | 每个 segment 都要存 | Segment 只存元数据，不存 content |
| 复杂度 | 与现有 Fragment 逻辑重复 | Segment 是增强，不替换 Fragment |

#### 2.4.6 实施步骤

```
Step 1: 创建 ConversationSegmenter 框架 (0.5h)
  - 定义类型和常量
  - 实现 BoundaryDecision 逻辑

Step 2: 实现 SegmentStore (0.5h)
  - Segment 持久化
  - 状态机转换

Step 3: 实现边界检测 (1h)
  - 时间 gap 检测
  - embedding drift 检测
  - 显式标记检测

Step 4: 实现 segmentFragments (1h)
  - 历史数据分段时间
  - 批量创建 segments

Step 5: 与 EventExtractor 集成 (0.5h)
  - closeSegment 时提取事件
```

---

### 模块 5: 安全脱敏 (SafetyModule)

#### 2.5.1 文件信息

| 属性 | 值 |
|------|-----|
| 新建文件 | `src/utils/safety.ts` |
| 行数预估 | ~250 行 |
| 依赖 | 无 |
| 测试文件 | `src/utils/safety.test.ts` |

#### 2.5.2 具体改什么

```typescript
// src/utils/safety.ts

// 1. Secret 模式
const SECRET_PATTERNS = [
  /Bearer\s+[a-zA-Z0-9\-_]+/gi,
  /api[_-]?key["\s:=]+[a-zA-Z0-9\-_]{16,}/gi,
  /secret["\s:=]+[a-zA-Z0-9\-_]{16,}/gi,
  /password["\s:=]+[^\s,}]+/gi,
  /token["\s:=]+[a-zA-Z0-9\-_]{16,}/gi,
  /ghp_[a-zA-Z0-9]{36}/g,  // GitHub PAT
  /sk-[a-zA-Z0-9]{20,}/g,  // OpenAI API Key
  // ... 更多
];

// 2. 结果类型
export interface SanitizedResult<T> {
  value: T;
  report: SanitizationReport;
}

export interface SanitizationReport {
  changed: boolean;
  textRedactions: number;
  keyRedactions: number;
  blockedSecretHits: number;
  depthRedactions: number;
}

// 3. 核心方法
export class SafetyModule {
  hasLikelySecret(text: string): boolean
  sanitizeText(text: string): SanitizedResult<string>
  sanitizeJson(value: any): SanitizedResult<any>
  sanitizeMemory(memory: Memory): SanitizedResult<Memory>
  sanitizeFragment(fragment: Fragment): SanitizedResult<Fragment>
  sanitizeContent(content: string): SanitizedResult<string>
}
```

#### 2.5.3 为什么要改

1. **当前问题**: 没有安全检查，API key 等可能泄露到记忆
2. **解决效果**: 自动检测并脱敏敏感信息
3. **应用场景**: 所有写入记忆的操作前都过一遍

#### 2.5.4 原因是什么

OpenHuman 的 `safety/` 实现了：
- Secret 模式检测
- 递归 JSON 脱敏
- 脱敏报告生成

#### 2.5.5 有什么隐患

| 隐患 | 影响 | 缓解措施 |
|------|------|---------|
| 误判 | 正常内容被脱敏 | 添加白名单机制 |
| 绕过 | 新 secret 模式未覆盖 | 定期更新 SECRET_PATTERNS |
| 性能 | 每次写入都检测 | 用正则缓存，增量检测 |

#### 2.5.6 实施步骤

```
Step 1: 创建 SafetyModule 框架 (0.5h)
  - 定义 Secret 模式
  - 实现 hasLikelySecret

Step 2: 实现 sanitizeText (0.5h)
  - 正则替换
  - 生成脱敏报告

Step 3: 实现 sanitizeJson (0.5h)
  - 递归处理对象
  - 深度脱敏

Step 4: 集成到 saveFragment (0.5h)
  - content 写入前脱敏

Step 5: 集成到 GraphStore / ProfileStore (0.5h)
  - 写入时检查
```

---

### 模块 6: EventStore (事件存储)

#### 2.6.1 文件信息

| 属性 | 值 |
|------|-----|
| 新建文件 | `src/data/event-store.ts` |
| 行数预估 | ~200 行 |
| 依赖 | LanceDBClient |
| 测试文件 | `src/data/event-store.test.ts` |

#### 2.6.2 具体改什么

```typescript
// src/data/event-store.ts

export interface Event {
  id: string;
  eventType: EventType;
  content: string;
  subject?: string;
  timestampRef?: string;
  confidence: number;
  segmentId?: string;
  sourceFragmentIds: string[];
  createdAt: number;
}

export class EventStore {
  async add(event: Event): Promise<string>
  async addBatch(events: Event[]): Promise<string[]>
  async getById(id: string): Promise<Event | null>
  async getBySegment(segmentId: string): Promise<Event[]>
  async getByType(eventType: EventType): Promise<Event[]>
  async search(query: string, limit?: number): Promise<Event[]>
  async delete(id: string): Promise<void>
  async count(): Promise<number>
}
```

#### 2.6.3 为什么要改

1. **当前问题**: ExtractedEvent 没有持久化
2. **解决效果**: 事件可查询、可追溯
3. **应用场景**: 查询"我之前做的所有决定"

#### 2.6.4 有什么隐患

| 隐患 | 影响 | 缓解措施 |
|------|------|---------|
| 重复 | 同一事件可能写入多次 | add 时去重 (eventType + content hash) |
| 存储膨胀 | 事件可能很多 | 设置 TTL，自动清理 |

#### 2.6.5 实施步骤

```
Step 1: 创建 EventStore 框架 (0.5h)
Step 2: 实现 LanceDB Schema (0.5h)
Step 3: 实现 CRUD (1h)
Step 4: 与 EventExtractor 集成 (0.5h)
```

---

### 模块 7: SegmentStore (分段存储)

#### 2.7.1 文件信息

| 属性 | 值 |
|------|-----|
| 新建文件 | `src/data/segment-store.ts` |
| 行数预估 | ~200 行 |
| 依赖 | LanceDBClient |
| 测试文件 | `src/data/segment-store.test.ts` |

#### 2.7.2 具体改什么

```typescript
// src/data/segment-store.ts

export class SegmentStore {
  async create(segment: ConversationSegment): Promise<string>
  async update(segment: ConversationSegment): Promise<void>
  async getById(id: string): Promise<ConversationSegment | null>
  async getBySession(sessionId: string): Promise<ConversationSegment[]>
  async getOpen(sessionId: string): Promise<ConversationSegment | null>
  async close(id: string): Promise<void>
  async delete(id: string): Promise<void>
  async count(): Promise<number>
}
```

#### 2.7.3 为什么要改

1. **当前问题**: ConversationSegmenter 没有持久化
2. **解决效果**: Segment 可跨 session 追溯
3. **应用场景**: timeline 查询、segment summary

---

## 三、修改文件详细说明

---

### 3.1 src/data/memory.ts

#### 具体改什么

```typescript
export interface Memory {
  // ... existing fields ...

  /**
   * 关联的知识图谱关系 IDs
   * 在写入 GraphStore 时自动建立关联
   */
  graphRelationIds?: string[];

  /**
   * 关联的事件 IDs
   * 在提取事件时自动建立关联
   */
  eventIds?: string[];

  /**
   * 关联的 segment ID
   * 用于 segment summary 查询
   */
  segmentId?: string;
}
```

#### 为什么要改

- Memory 是中心，需要关联 Graph/Event/Segment

#### 有什么隐患

- 循环引用风险 (Event → Memory, Memory → Event)
- **缓解**: 只存 ID，不存对象引用

---

### 3.2 src/system.ts

#### 具体改什么

```typescript
// 在 MemorySystem 构造函数中添加:

// 1. 新增模块初始化
private graphStore: GraphStore;
private profileStore: ProfileStore;
private eventStore: EventStore;
private segmentStore: SegmentStore;
private eventExtractor: EventExtractor;
private segmenter: ConversationSegmenter;
private safetyModule: SafetyModule;

constructor(config?: Config, options?: MemorySystemOptions) {
  // ... existing ...

  // 新增: 安全模块 (最早初始化，所有模块都依赖它)
  this.safetyModule = new SafetyModule();

  // 新增: GraphStore
  this.graphStore = new GraphStore(this.db);

  // 新增: ProfileStore
  this.profileStore = new ProfileStore(this.db);

  // 新增: EventStore
  this.eventStore = new EventStore(this.db);

  // 新增: SegmentStore
  this.segmentStore = new SegmentStore(this.db);

  // 新增: EventExtractor
  this.eventExtractor = new EventExtractor(
    this.eventStore,
    this.graphStore,
    this.embedding
  );

  // 新增: ConversationSegmenter
  this.segmenter = new ConversationSegmenter(
    this.segmentStore,
    this.embedding
  );
}
```

#### 为什么要改

- 系统入口需要初始化所有新模块

#### 有什么隐患

- 构造函数膨胀
- **缓解**: 未来可用 ModuleRegistry 模式

---

### 3.3 src/dreaming/consolidate.ts

#### 具体改什么

```typescript
// 在 consolidate 方法中添加:

async consolidate(fragments: Fragment[], memories: Memory[]): Promise<Memory[]> {
  // ... existing steps ...

  // 1. 事件提取 (在 summarize 后)
  const t_event = Date.now();
  const events = await this.eventExtractor.extractFromFragments(
    fragments.map(f => f.id)
  );
  this.eventLogger?.consolidateStep("event_extract", Date.now() - t_event, `events=${events.length}`);

  // 2. Facet 提取 (在评分后)
  const t_profile = Date.now();
  for (const memory of scored) {
    const facets = await this.profileStore.extractFacetsFromMemory(memory);
    await this.profileStore.upsertBatch(facets);
  }
  this.eventLogger?.consolidateStep("facet_extract", Date.now() - t_profile, `memories=${scored.length}`);

  return scored;
}
```

#### 为什么要改

- consolidate 是 DreamLoop 的核心，需要集成新能力

#### 有什么隐患

- LLM 调用成本增加
- **缓解**: 第一版只用启发式，不调 LLM

---

### 3.4 src/retrieval/hybrid.ts

#### 具体改什么

```typescript
// 在 retrieve 方法末尾添加:

async retrieve(query: string, limit: number = 10): Promise<Array<{content: string, agent: string}>> {
  // ... existing ...

  // 新增: 图谱查询结果
  const graphResults = await this.searchGraph(query, limit);

  // 新增: Profile context
  const profileContext = await this.getProfileContext();

  // 合并到最终结果
  return {
    ...existingResults,
    graphRelations: graphResults,
    profileContext: profileContext,
  };
}

private async searchGraph(query: string, limit: number) {
  // 1. 解析查询意图
  // 2. 提取实体和谓词
  // 3. 调用 graphStore.multiHopQuery
  // 4. 渲染为文本
}

private async getProfileContext(): Promise<string> {
  const activeFacets = await this.profileStore.getActive();
  return this.profileStore.renderContext(activeFacets);
}
```

#### 为什么要改

- 检索结果需要包含图谱关系和用户画像

#### 有什么隐患

- 增加检索延迟
- **缓解**: 图谱查询用缓存

---

### 3.5 src/data/lancedb.ts

#### 具体改什么

```typescript
// 在 init() 方法中添加新表:

await this.conn.execute(`
  CREATE TABLE IF NOT EXISTS graph (
    id TEXT PRIMARY KEY,
    namespace TEXT NOT NULL,
    subject TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    predicate TEXT NOT NULL,
    object TEXT NOT NULL,
    object_type TEXT NOT NULL,
    attrs_json TEXT NOT NULL,
    embedding BLOB,
    confidence REAL NOT NULL DEFAULT 1.0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(namespace, subject, predicate, object)
  );
`);

await this.conn.execute(`
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    content TEXT NOT NULL,
    subject TEXT,
    timestamp_ref TEXT,
    confidence REAL NOT NULL,
    segment_id TEXT,
    source_fragment_ids_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`);

await this.conn.execute(`
  CREATE TABLE IF NOT EXISTS segments (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    namespace TEXT NOT NULL DEFAULT 'default',
    start_fragment_id TEXT NOT NULL,
    end_fragment_id TEXT,
    start_timestamp INTEGER NOT NULL,
    end_timestamp INTEGER,
    turn_count INTEGER NOT NULL DEFAULT 0,
    summary TEXT,
    topic_keywords_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

await this.conn.execute(`
  CREATE TABLE IF NOT EXISTS profiles (
    id TEXT PRIMARY KEY,
    facet_type TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 0.5,
    evidence_count INTEGER NOT NULL DEFAULT 1,
    stability REAL NOT NULL DEFAULT 0.0,
    state TEXT NOT NULL DEFAULT 'active',
    user_state TEXT NOT NULL DEFAULT 'auto',
    class TEXT,
    cue_families_json TEXT,
    source_segment_ids_json TEXT,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    UNIQUE(facet_type, key)
  );
`);
```

#### 为什么要改

- LanceDB 需要知道新表的 Schema

#### 有什么隐患

- Schema 迁移复杂
- **缓解**: 全部用 CREATE TABLE IF NOT EXISTS，幂等

---

### 3.6 src/index.ts

#### 具体改什么

```typescript
// 添加新模块导出:

export { GraphStore, PREDICATE_TYPES } from "./data/graph";
export type { GraphRelation, EntityType, AddRelationOptions, QueryOptions } from "./data/graph";

export { ProfileStore } from "./data/profile";
export type { ProfileFacet, FacetType, FacetState, UserState, UpsertFacetOptions } from "./data/profile";

export { EventStore } from "./data/event-store";
export type { Event, EventType } from "./data/event-store";

export { SegmentStore } from "./data/segment-store";
export type { ConversationSegment, SegmentStatus } from "./data/segment-store";

export { EventExtractor } from "./dreaming/event-extractor";
export type { ExtractedEvent } from "./dreaming/event-extractor";

export { ConversationSegmenter } from "./dreaming/segmenter";
export type { BoundaryDecision, SegmentConfig } from "./dreaming/segmenter";

export { SafetyModule } from "./utils/safety";
export type { SanitizedResult, SanitizationReport } from "./utils/safety";
```

#### 为什么要改

- 外部需要 import 新模块

---

## 四、架构集成图

```
┌────────────────────────────────────────────────────────────────────┐
│                         MemorySystem                               │
├────────────────────────────────────────────────────────────────────┤
│  Data Layers (持久化)                                              │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐           │
│  │Fragment  │ │ Memory   │ │ Archive  │ │Graph (新)│           │
│  │Store     │ │Store    │ │Store    │ │          │           │
│  │ (L4)    │ │ (L2)    │ │ (L3)    │ │          │           │
│  └──────────┘ └──────────┘ └──────────┘ └──────────┘           │
│                      │                                             │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐                         │
│  │Profile   │ │Event     │ │Segment   │                         │
│  │(新)     │ │Store (新)│ │Store (新)│                         │
│  └──────────┘ └──────────┘ └──────────┘                         │
├────────────────────────────────────────────────────────────────────┤
│  Processing Layers                                                │
│  ┌──────────────────────┐  ┌──────────────────────┐            │
│  │    DreamingService    │  │  ConversationSegmenter│            │
│  │  ┌────────────────┐  │  │       (新)          │            │
│  │  │EventExtractor  │  │  └──────────────────────┘            │
│  │  │  (新)        │  │                                        │
│  │  └────────────────┘  │                                        │
│  └──────────────────────┘                                        │
├────────────────────────────────────────────────────────────────────┤
│  Utils                                                           │
│  ┌──────────────┐ ┌──────────────┐ ┌──────────────┐            │
│  │SafetyModule │ │EventLogger  │ │Embedding    │            │
│  │  (新)      │ │             │ │Service      │            │
│  └──────────────┘ └──────────────┘ └──────────────┘            │
└────────────────────────────────────────────────────────────────────┘
```

---

## 五、实施计划

### Phase 1: 基础安全 + 图谱 (预计 3 天)

| Day | Task | Files |
|-----|------|-------|
| 1 | SafetyModule 实现 | `src/utils/safety.ts` |
| 1 | SafetyModule 集成 | `src/system.ts`, `src/data/fragments.ts` |
| 2 | GraphStore 实现 | `src/data/graph.ts` |
| 2 | GraphStore LanceDB 集成 | `src/data/lancedb.ts` |
| 3 | Graph 多跳查询 | `src/data/graph.ts` |
| 3 | Memory.graphRelationIds 关联 | `src/data/memory.ts` |

### Phase 2: 用户画像 (预计 2 天)

| Day | Task | Files |
|-----|------|-------|
| 4 | ProfileStore 实现 | `src/data/profile.ts` |
| 4 | ProfileStore LanceDB 集成 | `src/data/lancedb.ts` |
| 5 | extractFacetsFromMemory | `src/data/profile.ts` |
| 5 | consolidate 集成 | `src/dreaming/consolidate.ts` |

### Phase 3: 事件 + 分段 (预计 3 天)

| Day | Task | Files |
|-----|------|-------|
| 6 | EventStore 实现 | `src/data/event-store.ts` |
| 6 | EventExtractor 实现 | `src/dreaming/event-extractor.ts` |
| 7 | SegmentStore 实现 | `src/data/segment-store.ts` |
| 7 | ConversationSegmenter 实现 | `src/dreaming/segmenter.ts` |
| 8 | DreamLoop 集成 | `src/dreaming/dreamloop.ts` |

### Phase 4: 检索增强 (预计 2 天)

| Day | Task | Files |
|-----|------|-------|
| 9 | HybridRetrieval 图谱查询 | `src/retrieval/hybrid.ts` |
| 9 | Profile context 渲染 | `src/data/profile.ts` |
| 10 | Index.ts 导出 | `src/index.ts` |
| 10 | 端到端测试 | - |

---

## 六、风险矩阵

| 风险 | 概率 | 影响 | 缓解措施 | 责任人 |
|------|------|------|---------|-------|
| LLM 成本超支 | 中 | 高 | Phase 1 不开 LLM，只用启发式 | - |
| 存储膨胀 | 高 | 中 | 添加 TTL，设置稳定性阈值 | - |
| 向量维度不匹配 | 低 | 高 | 统一 1024 维 | - |
| 循环引用 | 低 | 高 | 只存 ID，不存对象 | - |
| 破坏现有功能 | 中 | 高 | 每次修改后跑测试 | - |

---

## 七、验收标准

### 功能验收

- [ ] SafetyModule 能检测并脱敏常见 secret
- [ ] GraphStore 能添加/查询三元组
- [ ] ProfileStore 能 upsert 并渲染 user profile
- [ ] EventExtractor 能从碎片提取事件
- [ ] ConversationSegmenter 能检测边界并创建 segment
- [ ] consolidate 能调用事件提取和画像提取

### 性能验收

- [ ] SafetyModule 检测延迟 < 10ms
- [ ] GraphStore 查询延迟 < 100ms
- [ ] 检索结果包含 graphRelations 和 profileContext

### 稳定性验收

- [ ] 现有测试全部通过
- [ ] 新增模块有单元测试
- [ ] 端到端测试覆盖核心流程

---

## 八、后续规划

### Phase 2 (可选)

1. **LLM 增强提取**: 用 LLM 做事件和 Facet 的深度提取
2. **实体消歧**: 合并同一实体的不同表述
3. **Timeline 查询**: 按时间线展示事件/决定

### Phase 3 (可选)

1. **自然语言查询**: "我上个月做的所有决定"
2. **记忆推荐**: 基于 profile 自动推荐相关记忆
3. **跨记忆推理**: "因为 A 所以 B" 类推理

---

*文档版本: 1.0.0*
*最后更新: 2026-05-21*
