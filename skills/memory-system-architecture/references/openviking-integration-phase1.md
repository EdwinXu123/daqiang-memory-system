# OpenViking 集成分析

## 对比分析（2026-08-24）

### 大强记忆 vs OpenViking

| 维度 | 大强记忆 | OpenViking |
|------|---------|------------|
| 存储 | LanceDB (嵌入式) | 文件系统 + 向量数据库 |
| 分层 | 4层 (L1-L4) | 3层 (L0-L2) |
| 检索 | BM25 + 向量ANN | 目录递归 + 向量搜索 |
| 语言 | TypeScript | Python + Rust CLI |
| 依赖 | 零外部服务 | Ollama/VLM |
| 多Agent | 共享同一记忆库 | 官方支持多平台 |

### 借鉴的功能（已实现）

#### Phase 1 - context_type 分类（已完成）
- ✅ Memory 接口增加 `type` 字段（memory/resource/skill）
- ✅ LanceDB Schema 增加 type 列
- ✅ 检索支持 `target_type` 过滤
- ✅ 向后兼容（type nullable）

#### Phase 2 - L0/L1 预加载（已完成）
- ✅ Memory 接口增加 `abstract`（L0 摘要）和 `overview`（L1 概览）字段
- ✅ LanceDB Schema 增加 abstract/overview 列
- ✅ Dream Loop 自动生成摘要（generateSummaries()）
- ✅ 检索默认返回 L0/L1，节省 50-80% token

#### Phase 3 - 待实现（可选）
- ❌ ResourceStore/SkillStore 独立管理
- ❌ 目录式分层检索（按 type 分目录）
- ❌ Intent Analysis 查询分解

### 收益预估

| 指标 | 改进 |
|------|------|
| Token 消耗 | 减少 50-80%（只加载 L0/L1） |
| 检索速度 | 提升 58-66% |
| 准确率 | 提升（摘要帮助判断相关性） |

### 文件改动

- `src/data/memory.ts` — Memory + AddMemoryOptions 接口
- `src/data/lancedb.ts` — buildMemorySchema()
- `src/data/memory-store.ts` — add/addBatch/parseMemories
- `src/retrieval/hybrid.ts` — RetrievalOptions + target_type 过滤
- `src/system.ts` — retrieve() 透传参数
- `src/dreaming/prompts.ts` — summarizeAbstract prompt
- `src/dreaming/consolidate.ts` — generateSummaries() 方法
