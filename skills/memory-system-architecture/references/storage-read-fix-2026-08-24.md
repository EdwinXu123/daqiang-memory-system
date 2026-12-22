# 存储读取问题修复记录（2026-08-24）

## 发现的问题

### 1. parseEmbedding 未处理 Arrow Vector
- **症状**：所有记录的 embedding 长度为 0
- **根因**：LanceDB 返回的是 Arrow Vector 对象，不是普通数组
- **修复**：添加 `toArray()` 支持

### 2. parseTags 包含 null
- **症状**：部分记录 tags 为 `[null]` 或 `[null, null]`
- **根因**：LanceDB nullable 列会返回 null
- **修复**：过滤 null/undefined/空字符串

### 3. BigInt 不兼容
- **症状**：测试失败 "Cannot convert a BigInt value to a number"
- **根因**：LanceDB 0.18.0 + Arrow 17.0.0 不支持 BigInt
- **修复**：使用 `Date.now()` 替代 `BigInt(0)`

### 4. 重复数据
- **症状**：存在 3 组重复记录
- **修复**：按 content 去重，保留最新的

### 5. makeArrowTable + schema 不兼容
- **症状**：测试失败 "Table and inner RecordBatch schemas must be equivalent"
- **根因**：LanceDB 5.0+ 忽略显式 schema 参数
- **修复**：直接用数据创建表，不传 schema

## 修复内容

| 文件 | 修改 |
|------|------|
| `src/data/db-utils.ts` | parseEmbedding 添加 Arrow Vector 支持 |
| `src/data/db-utils.ts` | parseTags 过滤 null/空值 |
| `src/data/memory-store.ts` | 使用 Date.now() 替代 BigInt |
| `src/data/lancedb.ts` | initEventsTable 不传 schema |
| `tests/data/memory-type-integration.test.ts` | 修复测试用例 |

## 验证结果

```bash
npm run build   # ✅ 0 TypeScript 错误
npx jest        # ✅ 17/17 测试通过
```

## 数据库状态

| 表 | 记录数 |
|----|--------|
| refined_memory | 89条 |
| raw_fragments | 14条 |
| fragment_signals | 5966条 |
| archived_memory | 0条 |

## Hook 状态

- save-fragment/handler.js 未运行（需要手动启动）
- last_processed_timestamp.json 已处理 95 个 session 文件
