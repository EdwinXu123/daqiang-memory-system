# 大强记忆借鉴改造方案（OpenHuman + Hivemind）

> 整合 OpenHuman + Hivemind 两个外部记忆系统的优秀特性，制定大强记忆升级路线图。
>
> 对比目标：
> - **OpenHuman** (Rust) — 知识图谱 + 用户画像 + 事件提取 + 安全脱敏
> - **Hivemind** (activoloopai) — Agent 共享记忆系统
> - **当前系统**：大强记忆（四层架构 + BM25 + 向量 + MMR + Dream Loop）
>
> 最后更新: 2026-07-14

---

## 一、改造概览

### 1.1 模块总览

| 序号 | 功能模块 | 来源 | 优先级 | 状态 | 预计耗时 |
|------|---------|------|--------|------|----------|
| 1 | 会话总结（Session Summary） | Hivemind | P0 | ✅ 已完成 | 2天 |
| 2 | 召回信号分析（Signal Analytics） | Hivemind | P0 | ✅ 已完成 | 1天 |
| 3 | 安全脱敏（SafetyModule） | OpenHuman | P1 | ✅ 已完成 | 0.5天 |
| 4 | 语义 Query 改写（Query Rewriting） | Hivemind | P1 | ✅ 已完成 | 2天 |
| 5 | 用户画像（ProfileStore） | OpenHuman | P2 | ✅ 已完成 | 1天 |
| 6 | 事件提取+存储（EventExtractor + EventStore） | OpenHuman | P2 | 待开发 | 1天 |
| 7 | 技能提炼（Skillify / Pattern Detection） | Hivemind | P3 | ✅ 已完成（部分） | 5天 |
| 8 | Goal/KPI 结构化追踪 | Hivemind | P4 | 待开发 | 3天 |

### 1.2 已完成模块

#### ✅ 会话总结（Session Summary）

**问题**：当前只有碎片（太碎）和记忆（太精），缺中间层"这段对话聊了啥"的快速概览。

**实现**：
- `src/data/session-summary.ts` — SessionSummaryStore
- `src/summarization/session-summarizer.ts` — SessionSummarizer
- `src/data/lancedb.ts` — session_summaries 表
- Hook 集成：10分钟无新消息自动生成摘要

**实测**：自动提取核心话题 + 决策 + 标签

#### ✅ 召回信号分析（Signal Analytics）

**问题**：已有 FragmentSignalStore 但只做 recency 评分，没做深度分析。

**实现**：
- `src/dreaming/pruner.ts` — signalBoost() 方法
- `signal-report.js` — CLI 信号分析报告

**实测**：热门碎片 Top5、僵尸碎片检测、高频搜索词统计

### 1.3 已完成模块（补充）

#### ✅ P1 — 安全 + 检索增强

| 模块 | 状态 | 实现文件 |
|------|------|---------|
| SafetyModule | ✅ 已完成 | `src/utils/safety.ts` — 已在 `fragments.ts`、`memory-store.ts` 中集成 |
| Query Rewriting | ✅ 已完成 | `src/retrieval/query-rewriter.ts` — 已在 `hybrid.ts` 中集成 |

#### ✅ P3 — 技能提炼（部分完成）

| 模块 | 状态 | 实现文件 |
|------|------|---------|
| Skillify | ✅ 部分完成 | `src/dreaming/skill-extractor.ts` (335行) — 基础框架存在，需完善 |

### 1.4 待开发模块

#### 🟠 P2 — 结构化数据

| 模块 | 来源 | 核心价值 | 风险 |
|------|------|---------|------|
| EventExtractor + EventStore | OpenHuman | 事件维度查询（决定/承诺） | 中风险 |

#### 🔵 P3 — 高级功能

| 模块 | 来源 | 核心价值 | 风险 |
|------|------|---------|------|
| Goal/KPI Tracking | Hivemind | 目标状态追踪 + 月度报告 | 独立功能 |

### 1.4 暂缓/不做

| 模块 | 理由 |
|------|------|
| GraphStore (知识图谱) | 存储膨胀风险高，实体消歧复杂，等 ProfileStore 跑通后再评估 |
| ConversationSegmenter | 已有 SessionSummarizer 覆盖，Fragment 本身带 timestamp/sessionId |
| SegmentStore | 同上 |

### 1.5 核心改造模块（聚焦落地）

| # | 模块 | 作用 | 具体能实现什么 |
|---|------|------|--------------|
| 0 | **Fragment TTL** | 碎片生命周期 | 超过 180 天且零召回的碎片标记过期，解决只增不减问题 | 🔴 未开始 |
| 1 | **SafetyModule** | 安全脱敏 | 自动检测并脱敏 API key、Token、密码等敏感信息，防止泄露到记忆。所有写入记忆的操作前都过一遍安全检查 | ✅ 已完成 |
| 2 | **Query Rewriting** | 语义改写 | 把"查一下那个 OpenClaw 翻车的事"改写为"OpenClaw 配置 翻车 修复"，提升检索命中率 | ✅ 已完成 |
| 3 | **ProfileStore** | 用户画像 | 集中管理用户偏好、技能、角色等信息，支持 stability 检测（置信度随 evidence 累积提高），支持用户手动 pinned/forgotten | ✅ 已完成 |
| 4 | **EventStore** | 事件持久化 | 将提取的事件存入数据库，支持按类型/时间段查询。如："我之前做的所有决定"、"我承诺过什么" | 🔴 未开始 |
| 5 | **EventExtractor** | 事件提取 | 从对话中自动提取 fact(事实)、decision(决策)、commitment(承诺)、preference(偏好)、question(问题)、foresight(预见)六类事件，支持启发式 + LLM 两种模式 | 🔴 未开始 |
| 6 | **Skillify** | 技能提炼 | 从日常对话自动发现重复模式，提炼成 SKILL.md proposal | ✅ 部分完成（基础框架） |

#### 核心价值总结

```
┌─────────────────────────────────────────────────────────────────────┐
│                        改造能解决什么问题？                           │
├─────────────────────────────────────────────────────────────────────┤
│  原来：只有扁平的记忆条目（Fragment → Memory）                        │
│                                                                     │
│  改造后：                                                           │
│  ┌─────────┐    ┌─────────┐    ┌─────────┐    ┌─────────┐        │
│  │Fragment │───▶│ Memory  │───▶│ Profile │    │ Event   │        │
│  │(原始)   │    │(精选)   │    │(画像)   │    │(事件)   │        │
│  └─────────┘    └─────────┘    └─────────┘    └─────────┘        │
│       │              │              │              │              │
│       ▼              ▼              ▼              ▼              │
│  ┌─────────┐    ┌─────────┐    ┌─────────┐    ┌─────────┐        │
│  │Query   │───▶│ Session │───▶│ 检索融合 │    │ 检索融合 │        │
│  │Rewrite │    │ Summary │    │(混合查询)│    │(上下文)  │        │
│  └─────────┘    └─────────┘    └─────────┘    └─────────┘        │
├─────────────────────────────────────────────────────────────────────┤
│  SafetyModule ─── 安全保障，防止 secret 泄露                         │
│  Skillify ─── 从对话中发现可复用技能                                 │
└─────────────────────────────────────────────────────────────────────┘
```

---

## 二、详细方案

---

### 模块 0: 碎片 TTL 与过期清理

#### 2.0.1 文件信息

| 属性 | 值 |
|------|-----|
| 修改文件 | `src/data/fragments.ts` |
| 修改文件 | `src/dreaming/dreamloop.ts` |
| 修改文件 | `src/data/lancedb.ts` |
| 行数预估 | ~50 行新增 |
| 依赖 | FragmentSignalStore |

#### 2.0.2 具体改什么

**Fragment 类型新增字段：**
```typescript
export interface Fragment {
  // ... existing fields ...
  isExpired: boolean;  // 新增：是否已过期
}
```

**LanceDB Schema 新增列：**
```sql
ALTER TABLE fragments ADD COLUMN is_expired BOOLEAN DEFAULT false;
CREATE INDEX idx_expired ON fragments(is_expired);
```

**FragmentStore 新增方法：**
```typescript
// 获取过期候选碎片（is_dreamed=true, expired=false, timestamp < cutoff）
async getExpiredCandidates(ttlDays: number): Promise<Fragment[]>

// 批量标记过期
async markExpired(ids: string[]): Promise<void>

// 修改 getUndreamed() → 增加 AND is_expired = false 条件
// 修改 getAll() → 增加 AND is_expired = false 条件
```

**DreamLoop 集成：**
```typescript
// 在 run() 中增加 Step 2：过期扫描
async run(): Promise<DreamResult> {
  // Step 1: 处理未做梦碎片（现有逻辑）
  const undreamed = await this.fragmentStore.getUndreamed(BATCH_SIZE, ...);
  
  // Step 2: 扫描过期碎片（新增）
  const expiredCandidates = await this.fragmentStore.getExpiredCandidates(this.config.ttlDays);
  for (const frag of expiredCandidates) {
    const stats = await this.signalStore.getSignalStats(frag.id);
    if (stats.recallCount === 0 && !this.isPromotedToMemory(frag.id)) {
      await this.fragmentStore.markExpired([frag.id]);
    }
  }
  
  // Step 3: 继续原有 consolidate 流程...
}
```

#### 2.0.3 为什么要改

1. **当前问题**: FragmentStore 注释写的是"永不删除（只增不减）"，data 目录已达 383M
2. **解决效果**: 超过 180 天且从未被检索过的碎片标记过期，不再参与 DreamLoop 和检索
3. **应用场景**: 控制存储增长，保持系统性能

#### 2.0.4 降级规则

```
条件（全部满足）→ 标记 expired
├── is_dreamed = true
├── timestamp < now - TTL（默认 180 天）
└── recallCount == 0（从未被检索过）
```

**豁免规则（不删）：**
- 碎片已被晋升为 Memory → 不删
- recallCount > 0 → 说明有用，保留
- 碎片内容包含关键词（项目名、技术栈等）→ 保留

#### 2.0.5 有什么隐患

| 隐患 | 影响 | 缓解措施 |
|------|------|---------||
| 误删有用碎片 | 低 | recallCount > 0 豁免；可手动恢复 |
| 扫描性能 | 中 | 只扫描 dreamed + expired=false 的记录，加索引 |
| 数据丢失 | 低 | 只做标记，不做物理删除；后续可加备份机制 |

#### 2.0.6 实施步骤

```
Step 1: 修改 Fragment 类型 + LanceDB Schema (0.25h)
  - 添加 is_expired 字段
  - 创建索引

Step 2: 实现 getExpiredCandidates + markExpired (0.25h)
  - 查询条件：is_dreamed=true AND is_expired=false AND timestamp < cutoff

Step 3: 修改 getUndreamed/getAll → 过滤 expired (0.25h)

Step 4: DreamLoop 集成过期扫描 (0.25h)
  - 在 consolidate 前执行过期扫描
  - 利用 FragmentSignalStore 检查 recallCount

Step 5: 测试 (0.25h)
```

---

### 模块 1: 安全脱敏 (SafetyModule)

#### 2.1.1 文件信息

| 属性 | 值 |
|------|-----|
| 新建文件 | `src/utils/safety.ts` |
| 行数预估 | ~200 行 |
| 依赖 | 无 |
| 测试文件 | `src/utils/safety.test.ts` |

#### 2.1.2 具体改什么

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

#### 2.1.3 为什么要改

1. **当前问题**: 没有安全检查，API key 等可能泄露到记忆
2. **解决效果**: 自动检测并脱敏敏感信息
3. **应用场景**: 所有写入记忆的操作前都过一遍

#### 2.1.4 原因是什么

OpenHuman 的 `safety/` 实现了：
- Secret 模式检测
- 递归 JSON 脱敏
- 脱敏报告生成

#### 2.1.5 有什么隐患

| 隐患 | 影响 | 缓解措施 |
|------|------|---------|
| 误判 | 正常内容被脱敏 | 添加白名单机制 |
| 绕过 | 新 secret 模式未覆盖 | 定期更新 SECRET_PATTERNS |
| 性能 | 每次写入都检测 | 用正则缓存，增量检测 |

#### 2.1.6 实施步骤

```
Step 1: 创建 SafetyModule 框架 (0.25h)
  - 定义 Secret 模式
  - 实现 hasLikelySecret

Step 2: 实现 sanitizeText (0.25h)
  - 正则替换
  - 生成脱敏报告

Step 3: 实现 sanitizeJson (0.25h)
  - 递归处理对象
  - 深度脱敏

Step 4: 集成到 saveFragment (0.25h)
  - content 写入前脱敏

Step 5: 集成到 consolidate (0.25h)
  - Memory 写入前检查
```

---

### 模块 2: 语义 Query 改写（Query Rewriting）

#### 2.2.1 文件信息

| 属性 | 值 |
|------|-----|
| 新建文件 | `src/retrieval/query-rewriter.ts` |
| 行数预估 | ~200 行 |
| 依赖 | LLMClient |
| 测试文件 | `src/retrieval/query-rewriter.test.ts` |

#### 2.2.2 具体改什么

```typescript
// src/retrieval/query-rewriter.ts

// 1. 改写策略
const REWRITE_STRATEGIES = [
  // 去口语化
  { pattern: /查一下.*?(.+)/, replace: '$1' },
  { pattern: /帮我找.*?关于(.+)/, replace: '$1' },
  { pattern: /.*?(那个|这个|什么的).*(.+)/, replace: '$2' },
  // 补充同义词
  { synonym: { '翻车': '配置错误', '崩了': '崩溃', '报错': 'error' } },
  // 提取关键词
  { extractKeywords: true },
];

// 2. 核心方法
export class QueryRewriter {
  rewrite(query: string): RewrittenQuery
  async rewriteWithLLM(query: string): Promise<RewrittenQuery>
  applyStrategy(query: string, strategy: RewriteStrategy): string
  getSynonyms(term: string): string[]
}
```

#### 2.2.3 为什么要改

1. **当前问题**: 用户输入模糊，检索命中率低
2. **解决效果**: "查一下那个 OpenClaw 翻车的事" → "OpenClaw 配置 翻车 修复"
3. **应用场景**: 检索前自动改写 query

#### 2.2.4 原因是什么

Hivemind 的 Query Rewriting 解决了自然语言查询与精确关键词之间的鸿沟。

#### 2.2.5 有什么隐患

| 隐患 | 影响 | 缓解措施 |
|------|------|---------|
| 改写过度 | 改变原意 | 保留原始 query 作为 fallback |
| LLM 成本 | 每次检索都调用 LLM | 缓存改写结果，只对新 query 调用 LLM |
| 规则维护 | 同义词库需要持续更新 | 第一版只做简单去口语化 |

#### 2.2.6 实施步骤

```
Step 1: 定义 RewriteStrategy 接口 (0.25h)
Step 2: 实现基础改写（去口语化、同义词）(0.5h)
Step 3: 集成 LLM 改写（可选，Phase 2）(0.5h)
Step 4: 集成到 hybrid.ts retrieve 流程 (0.5h)
Step 5: 缓存层 (0.25h)
```

---

### 模块 3: 用户画像 (ProfileStore)

#### 2.3.1 文件信息

| 属性 | 值 |
|------|-----|
| 新建文件 | `src/data/profile.ts` |
| 行数预估 | ~350 行 |
| 依赖 | LanceDBClient |
| 测试文件 | `src/data/profile.test.ts` |

#### 2.3.2 具体改什么

```typescript
// src/data/profile.ts

// 1. Facet 类型
export type FacetType = "preference" | "skill" | "role" | "personality" | "context";
export type FacetState = "active" | "provisional" | "candidate" | "dropped";
export type UserState = "auto" | "pinned" | "forgotten";

export interface ProfileFacet {
  id: string;
  facetType: FacetType;
  key: string;           // e.g., "skill/python", "preference/code-style"
  value: string;
  confidence: number;
  evidenceCount: number;
  stability: number;   // 0-1，越高越稳定
  state: FacetState;
  userState: UserState;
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
```

#### 2.3.3 为什么要改

1. **当前问题**: 偏好、技能等信息分散在 Memory 中，难以系统化
2. **解决效果**: 集中管理用户画像，支持 stability 检测
3. **应用场景**: 对话时自动加载 user profile，提供个性化上下文

#### 2.3.4 原因是什么

OpenHuman 的 `profile.rs` 实现了：
- Facet 累积 (evidence_count)
- 稳定性检测 (stability score)
- 用户控制 (pinned/forgotten)
- 分类 (style/identity/tooling...)

#### 2.3.5 有什么隐患

| 隐患 | 影响 | 缓解措施 |
|------|------|---------|
| LLM 调用成本 | extractFacetsFromMemory 需要调用 LLM | 第一版先只用启发式提取 |
| Facet 膨胀 | 大量低价值 Facet 污染 | 设置 stability 阈值，低于阈值自动删除 |
| 与 Memory 重复 | 同一信息存两处 | Facet 是 Memory 的补充，Memory 仍是主存储 |

#### 2.3.6 实施步骤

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

### 模块 4: 事件提取器 (EventExtractor)

#### 2.4.1 文件信息

| 属性 | 值 |
|------|-----|
| 新建文件 | `src/dreaming/event-extractor.ts` |
| 行数预估 | ~200 行 |
| 依赖 | 无（第一版纯启发式） |
| 测试文件 | `src/dreaming/event-extractor.test.ts` |

#### 2.4.2 具体改什么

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
  fact: ["i'm based in", "i live in", "i work at", "my name is", "i'm a", "my role is"],
  decision: ["let's go with", "i've decided", "we decided", "the decision is", "going with"],
  commitment: ["by friday", "by monday", "deadline is", "i will", "i'll do", "i promise"],
  preference: ["i prefer", "i like", "i love", "i hate", "my favorite", "i usually"],
  question: ["how do i", "how can i", "what's the best", "which one"],
  foresight: ["i think will", "probably going to", "might need to"],
};

// 3. 核心方法
export class EventExtractor {
  extractHeuristic(text: string): ExtractedEvent[]
  filterByType(events: ExtractedEvent[], type: EventType): ExtractedEvent[]
  renderEvents(events: ExtractedEvent[]): string
}
```

#### 2.4.3 为什么要改

1. **当前问题**: Memory 只是原始对话的压缩，没有提取关键事件
2. **解决效果**: 自动从对话中提取决定、承诺、偏好等
3. **应用场景**: 快速回顾"我之前决定用什么技术"

#### 2.4.4 原因是什么

OpenHuman 的 `events.rs` 实现了两层提取（启发式 + LLM）。

#### 2.4.5 有什么隐患

| 隐患 | 影响 | 缓解措施 |
|------|------|---------|
| 误提取 | 模式匹配可能不准确 | 第一版只做启发式，不开 LLM |
| 重复提取 | 同一事件可能提取多次 | EventStore 去重 (eventType + content hash) |
| 事件爆炸 | 大量低价值事件 | 只提取 confidence > 0.7 的 |

#### 2.4.6 实施步骤

```
Step 1: 创建 EventExtractor 框架 (0.25h)
  - 定义类型和常量
  - 实现 extractHeuristic

Step 2: 实现 EventStore (0.25h)
  - 事件持久化
  - 去重逻辑

Step 3: 实现 extractFromFragments (0.5h)
  - 遍历 Fragment
  - 调用 extractHeuristic
  - 写入 EventStore

Step 4: 实现 renderEvents (0.25h)
  - 输出 Markdown 格式

Step 5: 与 DreamLoop 集成 (0.25h)
  - 在 consolidate 后调用
```

---

### 模块 5: EventStore (事件存储)

#### 2.5.1 文件信息

| 属性 | 值 |
|------|-----|
| 新建文件 | `src/data/event-store.ts` |
| 行数预估 | ~150 行 |
| 依赖 | LanceDBClient |
| 测试文件 | `src/data/event-store.test.ts` |

#### 2.5.2 具体改什么

```typescript
// src/data/event-store.ts

export interface Event {
  id: string;
  eventType: EventType;
  content: string;
  subject?: string;
  timestampRef?: string;
  confidence: number;
  sourceFragmentIds: string[];
  createdAt: number;
}

export class EventStore {
  async add(event: Event): Promise<string>
  async addBatch(events: Event[]): Promise<string[]>
  async getById(id: string): Promise<Event | null>
  async getByType(eventType: EventType): Promise<Event[]>
  async search(query: string, limit?: number): Promise<Event[]>
  async count(): Promise<number>
}
```

#### 2.5.3 为什么要改

1. **当前问题**: ExtractedEvent 没有持久化
2. **解决效果**: 事件可查询、可追溯
3. **应用场景**: 查询"我之前做的所有决定"

#### 2.5.4 有什么隐患

| 隐患 | 影响 | 缓解措施 |
|------|------|---------|
| 重复 | 同一事件可能写入多次 | add 时去重 (eventType + content hash) |
| 存储膨胀 | 事件可能很多 | 设置 TTL，自动清理 |

---

### 模块 6: 知识图谱 (GraphStore)

> **状态：暂缓**
>
> 保留此章节供未来参考。当前优先级低于 ProfileStore + EventStore。
> 等 ProfileStore 稳定运行、数据质量有保障后，再评估是否引入知识图谱。

#### 2.6.1 文件信息

| 属性 | 值 |
|------|-----|
| 新建文件 | `src/data/graph.ts` |
| 行数预估 | ~500 行 |
| 依赖 | LanceDBClient |
| 测试文件 | `src/data/graph.test.ts` |

#### 2.6.2 具体改什么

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
}

// 3. 谓词常量
export const PREDICATE_TYPES = {
  OWNS: "OWNS", WORKS_FOR: "WORKS_FOR", LOCATED_IN: "LOCATED_IN",
  USES: "USES", PREFERS: "PREFERS", DECIDED: "DECIDED",
  COMMITTED: "COMMITTED", RELATED_TO: "RELATED_TO",
} as const;
```

#### 2.6.3 为什么要改

1. **当前问题**: 大强记忆只有平铺的记忆条目，没有知识之间的关联结构
2. **解决效果**: 可以表达"A 使用 B"、"我是 C 的作者"这类关系
3. **检索增强**: 支持"我用什么技术栈"这类多跳查询

#### 2.6.4 有什么隐患

| 隐患 | 影响 | 缓解措施 |
|------|------|---------|
| 存储膨胀 | Graph 记录可能比 Memory 还多 | 添加 TTL，定期删除低置信度关系 |
| 嵌入向量成本 | 每条关系都生成 1024 维向量 | 用 subject/object 的 embedding 组合代替独立生成 |
| 实体消歧 | 同一个实体不同表述难以合并 | 第一版先不做消歧，用字符串匹配 |
| 复杂度增加 | 与 Memory 的边界模糊 | Graph 是 Memory 的补充，不做独立检索入口 |

---

### 模块 7: 技能提炼（Skillify / Pattern Detection）

> **来源**: Hivemind
> **状态**: 待开发
> **预计**: 5天

#### 2.7.1 核心价值

从日常对话自动发现重复模式，提炼成 SKILL.md proposal。

#### 2.7.2 具体改什么

```typescript
// src/dreaming/pattern-detector.ts

export class PatternDetector {
  // 语义聚类：找出相似对话片段
  async clusterPatterns(fragments: Fragment[]): Promise<Cluster[]>
  
  // 跨 session 模式识别
  async detectCrossSessionPatterns(clusters: Cluster[]): Promise<Pattern[]>
  
  // 生成候选 skill 描述
  async generateSkillDescription(pattern: Pattern): Promise<SkillProposal>
}

// src/dreaming/skill-generator.ts

export class SkillGenerator {
  async createProposal(skill: SkillDescription): Promise<string>
  // 调用 skill_workshop 创建 proposal
}
```

#### 2.7.3 实施步骤

```
Step 1: PatternDetector 框架 (1h)
  - 语义聚类算法
  - 跨 session 模式识别

Step 2: SkillGenerator (1h)
  - 生成候选 skill 描述
  - 集成 skill_workshop

Step 3: 集成到 DreamLoop (1h)
  - consolidate 阶段增加 PatternDetection 步骤

Step 4: 测试与优化 (2h)
```

---

## 三、修改文件详细说明

---

### 3.1 src/system.ts

#### 具体改什么

```typescript
// 在 MemorySystem 构造函数中添加:

// 1. 新增模块初始化（按依赖顺序）
private safetyModule: SafetyModule;
private profileStore: ProfileStore;
private eventStore: EventStore;
private eventExtractor: EventExtractor;
private queryRewriter: QueryRewriter;

constructor(config?: Config, options?: MemorySystemOptions) {
  // ... existing ...

  // 新增: 安全模块 (最早初始化，所有模块都依赖它)
  this.safetyModule = new SafetyModule();

  // 新增: ProfileStore
  this.profileStore = new ProfileStore(this.db);

  // 新增: EventStore
  this.eventStore = new EventStore(this.db);

  // 新增: EventExtractor
  this.eventExtractor = new EventExtractor(this.eventStore);

  // 新增: Query Rewriter
  this.queryRewriter = new QueryRewriter();
}
```

#### 为什么要改

- 系统入口需要初始化所有新模块

---

### 3.2 src/dreaming/consolidate.ts

#### 具体改什么

```typescript
async consolidate(fragments: Fragment[], memories: Memory[]): Promise<Memory[]> {
  // ... existing steps ...

  // 1. 事件提取 (在 summarize 后)
  const events = await this.eventExtractor.extractFromFragments(fragments);
  this.eventLogger?.log("event_extract", `events=${events.length}`);

  // 2. Facet 提取 (在评分后)
  for (const memory of scored) {
    const facets = await this.profileStore.extractFacetsFromMemory(memory);
    await this.profileStore.upsertBatch(facets);
  }

  return scored;
}
```

#### 为什么要改

- consolidate 是 DreamLoop 的核心，需要集成新能力

---

### 3.3 src/retrieval/hybrid.ts

#### 具体改什么

```typescript
async retrieve(query: string, limit: number = 10): Promise<Array<{content: string, agent: string}>> {
  // 1. Query Rewriting
  const rewritten = this.queryRewriter.rewrite(query);

  // ... existing retrieval logic using rewritten query ...

  // 2. 注入 Profile context
  const profileContext = await this.getProfileContext();

  return {
    ...existingResults,
    profileContext: profileContext,
  };
}

private async getProfileContext(): Promise<string> {
  const activeFacets = await this.profileStore.getActive();
  return this.profileStore.renderContext(activeFacets);
}
```

#### 为什么要改

- 检索结果需要包含改写后的 query 和用户画像 context

---

### 3.4 src/data/lancedb.ts

#### 具体改什么

```typescript
// 在 init() 方法中添加新表:

// profiles 表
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
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    UNIQUE(facet_type, key)
  );
`);

// events 表
await this.conn.execute(`
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    content TEXT NOT NULL,
    subject TEXT,
    timestamp_ref TEXT,
    confidence REAL NOT NULL,
    source_fragment_ids_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`);

// graph 表 (暂缓，预留 Schema)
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
```

#### 为什么要改

- LanceDB 需要知道新表的 Schema

---

## 四、实施计划

### Phase 0: Fragment TTL（预计 0.5 天）

| Day | Task | Files |
|-----|------|-------|
| 0 | Fragment TTL 实现 | `src/data/fragments.ts`, `src/data/lancedb.ts` |
| 0 | DreamLoop 集成 | `src/dreaming/dreamloop.ts` |

### Phase 1: SafetyModule + Query Rewriting（预计 2 天）

| Day | Task | Files |
|-----|------|-------|
| 1 | SafetyModule 实现 | `src/utils/safety.ts` |
| 1 | SafetyModule 集成 | `src/system.ts`, `src/data/fragments.ts` |
| 2 | Query Rewriting 实现 | `src/retrieval/query-rewriter.ts` |
| 2 | Query Rewriting 集成 | `src/retrieval/hybrid.ts` |

### Phase 2: ProfileStore（✅ 已完成）

| Day | Task | Files |
|-----|------|-------|
| 3 | ProfileStore 实现 | `src/data/profile.ts` |
| 3 | ProfileStore LanceDB 集成 | `src/data/lancedb.ts` |
| 3 | MemorySystem 集成 | `src/system.ts` |

### Phase 3: EventExtractor + EventStore（待开发）

| Day | Task | Files |
|-----|------|-------|
| 4 | EventStore 实现 | `src/data/event-store.ts` |
| 4 | EventExtractor 实现 | `src/dreaming/event-extractor.ts` |
| 4 | DreamLoop 集成 | `src/dreaming/consolidate.ts` |

### Phase 4: 集成测试与清理（预计 0.5 天）

| Day | Task |
|-----|------|
| 5 | 端到端测试：saveFragment → dream → retrieve 全链路 |
| 5 | 检查现有测试是否通过 |
| 5 | Fragment TTL 验证：expired 碎片不再出现在查询结果中 |

---

## 五、风险矩阵

| 风险 | 概率 | 影响 | 缓解措施 |
|------|------|------|---------|
| Fragment TTL 误删 | 低 | 中 | recallCount > 0 豁免；Fragment 只标记不物理删除 |
| SafetyModule 误判正常内容 | 低 | 低 | 白名单机制，只替换高置信度匹配 |
| ProfileStore facet 膨胀 | 中 | 中 | stability 阈值自动清理 |
| EventExtractor 误提取 | 中 | 低 | 只保留 confidence > 0.6 的事件 |
| 破坏现有 DreamLoop | 低 | 高 | 每个 Phase 独立测试，不改核心流程 |
| LanceDB Schema 冲突 | 低 | 中 | CREATE TABLE IF NOT EXISTS，幂等创建 |

---

## 六、验收标准

### 功能验收

- [x] Fragment TTL 能正确标记过期碎片（180 天 + 零召回）
- [x] expired 碎片不再出现在 getUndreamed() 和 retrieve 结果中
- [x] SafetyModule 能检测并脱敏常见 secret
- [x] Query Rewriting 能把自然语言转为精确关键词
- [x] ProfileStore 能 upsert 并渲染 user profile
- [ ] EventExtractor 能从碎片提取事件
- [ ] consolidate 能调用事件提取和画像提取

### 性能验收

- [ ] SafetyModule 检测延迟 < 10ms
- [ ] Query Rewriting 改写延迟 < 50ms
- [ ] 检索结果包含 profileContext

### 稳定性验收

- [ ] 现有测试全部通过
- [ ] 新增模块有单元测试
- [ ] 端到端测试覆盖核心流程

---

## 七、后续规划

### Phase 2 (可选)

1. **LLM 增强提取**: 用 LLM 做事件和 Facet 的深度提取
2. **实体消歧**: 合并同一实体的不同表述
3. **Timeline 查询**: 按时间线展示事件/决定

### Phase 3 (可选)

1. **GraphStore 知识图谱**: 当 ProfileStore 稳定后引入
2. **Skillify 技能提炼**: 从重复模式自动发现可复用技能
3. **Goal/KPI 追踪**: 目标状态追踪 + 月度报告

---

*文档版本: 2.1.0*
*最后更新: 2026-07-14*
