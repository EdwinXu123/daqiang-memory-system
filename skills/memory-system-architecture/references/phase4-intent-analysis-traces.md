# Phase 4 实现总结 - Intent Analysis + Observable Traces

## 新增文件

| 文件 | 说明 | 行数 |
|------|------|------|
| `src/retrieval/intent-analyzer.ts` | IntentAnalyzer 类，将查询分解为 TypedQuery[] | 168 |
| `src/retrieval/trace.ts` | TraceBuilder + printTrace，记录检索过程 | 106 |
| `src/retrieval/traceable-retrieval.ts` | TraceableHybridRetrieval，带 trace 的检索 | 124 |

## 修改文件

| 文件 | 改动 |
|------|------|
| `src/system.ts` | 使用 TraceableHybridRetrieval，传入 LLM 客户端 |
| `bin/ov.js` | 支持 `--trace` 参数 |

**总计：+398 行新增**

---

## 核心功能

### 1. Intent Analysis（意图分析）

用户查询 → LLM 分析 → 生成 TypedQuery[] → 分别检索每种类型 → 合并结果

```typescript
// 用户输入
"大哥的 Agnes 配置"

// LLM 分析意图
→ TypedQuery[]: [
  { type: 'memory', query: 'Agnes 配置偏好', confidence: 0.9 },
  { type: 'resource', query: 'Agnes API 文档', confidence: 0.7 },
  { type: 'skill', query: 'Agnes 使用流程', confidence: 0.6 }
]

// 分别检索每种类型
memory_results = await retrieve('Agnes 配置偏好', type='memory')
resource_results = await retrieve('Agnes API 文档', type='resource')
skill_results = await retrieve('Agnes 使用流程', type='skill')

// 合并重排序
return mmr_rerank(memory_results + resource_results + skill_results)
```

### 2. Observable Traces（可观测性）

记录检索过程每一步，方便调试和性能分析：

```typescript
{
  query: "Agnes 配置",
  steps: [
    { step: 'intent_analysis', duration_ms: 1200, intent: '查找 Agnes 相关配置' },
    { step: 'search_memory', duration_ms: 500, count: 5 },
    { step: 'search_resource', duration_ms: 300, count: 3 },
    { step: 'search_skill', duration_ms: 200, count: 2 },
    { step: 'merge_results', duration_ms: 50, totalResults: 10 }
  ],
  totalDurationMs: 2250,
  resultCount: 10
}
```

---

## 使用方式

```bash
# 基本搜索
ov search "Agnes 配置"

# 带 trace 输出（调试用）
ov search "Agnes 配置" --trace

# 添加记忆
ov add "大哥喜欢用 TypeScript"

# 查看统计
ov stats
```

---

## 测试状态

```bash
npm run build  # ✅ 编译通过（3个预存错误）
npx jest       # ✅ 5/5 单元测试通过
```

集成测试失败原因：LanceDB schema 兼容性问题（见 references/lancedb-schema-troubleshooting.md）

---

## 四阶段完成情况

| Phase | 功能 | 状态 |
|-------|------|------|
| 1 | type 字段支持 | ✅ 完成 |
| 2 | L0/L1 预加载 | ✅ 完成 |
| 3 | Resource/Skill Store + CLI | ✅ 完成 |
| 4 | Intent Analysis + Traces | ✅ 完成 |

---

## 待优化（可选）

1. **Profile Context 集成** - 检索时自动注入画像上下文
2. **Trace 持久化** - 保存 trace 到日志文件供事后分析
3. **Hierarchical Directory** - 目录式分层存储（工作量大，收益边际递减）

---

## LanceDB Schema 兼容性问题

### 问题现象

```
TypeError: Table and inner RecordBatch schemas must be equivalent.
Error: Found field not in schema: type at row 0
```

### 根因

LanceDB 0.18.0 + Apache Arrow 17.0.0 的 `makeArrowTable()` 会忽略显式 schema 参数，从数据推断类型。当 dummyData 缺少 nullable 字段时，创建的表也不包含这些字段，导致后续 add() 失败。

### 解决方案

参见 references/lancedb-schema-troubleshooting.md
