# LanceDB 表创建最佳实践

## 问题背景

LanceDB 0.18.0 + Apache Arrow 17.0.0 有严格的 schema 要求：
- `makeArrowTable()` 会忽略显式 schema 参数
- nullable 字段不能用 `null`，必须用空字符串 `''` 或 `undefined`
- Array 字段不能为空，至少需要一个元素

## 正确做法

### 创建表（推荐方式）

```typescript
// 直接创建表，让 LanceDB 自动推断 schema
const table = await conn.createTable('refined_memory', [{
  id: 'init',
  content: ' ',
  embedding: new Array(1024).fill(0),
  score: 0,
  tags: ['x'],                    // 必须有元素
  createdAt: Date.now(),          // 用普通数字，不用 BigInt
  updatedAt: Date.now(),
  sourceFragments: ['x'],         // 必须有元素
  type: '',                       // nullable 用空字符串
  abstract: '',
  overview: ''
}]);
await table.delete("id = 'init'");
```

### 添加数据到已有表

```typescript
// 获取表 schema
const table = await db.getMemoryTable();
const schema = await table.schema;

// 使用 schema 创建 Arrow Table
const { makeArrowTable } = require('@lancedb/lancedb');
const arrowRow = makeArrowTable([memory], { schema });
await table.add(arrowRow);
```

### 空表初始化

```typescript
// 第一次添加时，表是空的
const table = await db.getMemoryTable();
const sample = await table.query().limit(1).toArray();

if (sample.length === 0) {
  // 空表，直接添加第一行来初始化 schema
  await table.add([memory]);
} else {
  // 非空表，获取 schema 后添加
  const schema = await table.schema;
  const arrowRow = makeArrowTable([memory], { schema });
  await table.add(arrowRow);
}
```

## 常见错误

### 错误 1: 使用 BigInt

```typescript
// ❌ 错误
createdAt: BigInt(0)

// ✅ 正确
createdAt: Date.now()
```

### 错误 2: Array 字段为空

```typescript
// ❌ 错误
tags: []
sourceFragments: []

// ✅ 正确
tags: ['__none__']
sourceFragments: ['__none__']
```

### 错误 3: nullable 字段用 null

```typescript
// ❌ 错误
abstract: null
overview: null

// ✅ 正确
abstract: ''
overview: ''
```

## 版本兼容性

| 组件 | 版本 | 说明 |
|------|------|------|
| @lancedb/lancedb | 0.18.0 | 不要用 0.27.x |
| apache-arrow | 17.0.0 | 不要用 13.x |
| Node.js | v22.23.1 | LTS 版本 |
