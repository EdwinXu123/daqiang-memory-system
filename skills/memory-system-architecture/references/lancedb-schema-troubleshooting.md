# LanceDB Schema 兼容性问题解决方案

> 更新日期: 2026-08-24
> **稳定版本**: @lancedb/lancedb@0.18.0 + apache-arrow@17.0.0

## 问题背景

LanceDB 0.27.x + Apache Arrow 13.x + Node.js v22 存在根本性兼容问题：
- 无法创建包含 nullable 字段的表
- `makeArrowTable()` 不接受显式 schema 参数
- schema 推断失败导致类型不匹配

## 解决方案

### 1. 安装命令（必须使用此版本）

```bash
cd ~/Project/memory-system
npm install @lancedb/lancedb@0.18.0 apache-arrow@17.0.0 --legacy-peer-deps
npm run build
```

**版本组合**：
- `@lancedb/lancedb`: 0.18.0（兼容 Node.js v22）
- `apache-arrow`: 17.0.0（稳定版本）

### 2. 表创建模式

**空表初始化**：
```typescript
// 直接创建表，LanceDB 会自动推断 schema
const table = await conn.createTable('refined_memory', [
  { id: 'init', content: ' ', embedding: new Array(1024).fill(0), score: 0 }
]);
await table.delete("id = 'init'");
```

**添加数据到已有表**：
```typescript
const { makeArrowTable } = require('@lancedb/lancedb');

// 获取表 schema
let tableSchema: any;
try {
  tableSchema = await table.schema;
} catch (e) {
  tableSchema = null;
}

if (tableSchema && tableSchema.fields && tableSchema.fields.length > 0) {
  // 使用表 schema 创建 Arrow Table
  const arrowRow = makeArrowTable([row], { schema: tableSchema });
  await table.add(arrowRow);
} else {
  // 无 schema，直接添加（自动推断）
  await table.add([row]);
}
```

### 3. MemoryStore 迁移逻辑

当表已存在但不包含新字段时，**不要重建表**，用 `addColumns`（见文末「加字段的正确做法：addColumns」）。下面这段是旧做法，只当反例看：它先 `dropTable` 再写回，写回一失败整张表就空了。（2026-12-15 已从 memory-store.ts 删除，迁移统一由 initMemoryTable 负责。）

```typescript
private async _migrateTable(table: any): Promise<void> {
  // 1. 读取所有数据
  const allData = await table.query().toArray();

  // 2. 删除旧表
  await this.db.connection!.dropTable('refined_memory');

  // 3. 创建新表（包含所有字段，用空字符串占位）
  const dummyData = [{
    id: 'init',
    content: ' ',
    embedding: new Array(1024).fill(0),
    score: 0,
    tags: ['x'],
    createdAt: BigInt(0),
    updatedAt: BigInt(0),
    sourceFragments: ['x'],
    type: '',        // nullable placeholder
    abstract: '',    // nullable placeholder
    overview: '',    // nullable placeholder
  }];
  const newTable = await this.db.connection!.createTable('refined_memory', dummyData);
  await newTable.delete("id = 'init'");

  // 4. 迁移数据
  if (allData.length > 0) {
    const migratedData = allData.map(row => ({
      ...row,
      type: row.type || '',
      abstract: row.abstract || '',
      overview: row.overview || ''
    }));
    await newTable.add(migratedData);
  }

  // 5. 更新缓存
  this.db.tableCache.set('refined_memory', newTable);
}
```

## 关键教训

1. **加字段用 `table.addColumns([{ name, valueSql }])`** - 不要重建表（重建时写回一失败就丢光整张表）
2. **nullable 字段必须用空字符串占位** - 不能用 null
3. **Array 字段不能为空** - 至少需要一个元素（如 `['x']`）
4. **创建 events 表时不要传 schema** - 直接用数据创建，LanceDB 会自动推断
5. **BigInt 会导致类型推断问题** - 创建表时用 `BigInt(0)`，添加数据时用普通数字

## 常见错误

| 错误信息 | 原因 | 解决方案 |
|----------|------|----------|
| `Table and inner RecordBatch schemas must be equivalent` | schema 不匹配 | 确保 dummyData 包含所有字段 |
| `Found field not in schema: type` | 表无 type 字段 | 迁移表或重建表 |
| `Failed to infer data type for field tags` | 空数组 | 使用 `['x']` 占位 |
| `Append with different schema` | 添加数据时类型不匹配 | 使用 `makeArrowTable([row], { schema })` |

## 版本兼容性对比

| 组合 | 状态 | 说明 |
|------|------|------|
| @lancedb/lancedb@0.18.0 + apache-arrow@17.0.0 | ✅ **已验证稳定** | 当前生产版本 |
| @lancedb/lancedb@0.27.2 + apache-arrow@13.0.0 | ❌ 不兼容 | Node.js v22 下有 bug |
| @lancedb/lancedb@0.10.0 + apache-arrow@12.0.0 | ⚠️ 曾尝试 | 功能正常但不够稳定 |

## 加字段的正确做法：addColumns（2026-12-15 实测）

加列**不要**「读全量 → dropTable → createTable → 写回」：一旦写回失败，整张表就是空的（真实库 1877 行 L2 记忆的一次实测就是这个下场）。用 Lance 的 ADD COLUMN：

```ts
await table.addColumns([{ name: 'isPermanent', valueSql: 'false' }]);
```

- 1877 行 134ms 完成，行数不变，`embedding` 仍是 FixedSizeList(1024, Float32)，已有索引不受影响。
- 可一次传多个列；`valueSql` 是 SQL 表达式，可引用已有列（如 `{ name: 'type', valueSql: "'memory'" }`）。
- 判断缺哪些列要用 `table.schema().fields`，不要抽样一行：空表会抽样不到，误判成「全缺」。

## 大小写敏感的列名：只能用反引号

DataFusion 会把裸标识符转小写，双引号在这套方言里被当字符串字面量：

| 写法 | 结果 |
|------|------|
| `isPermanent = true` | ❌ No field named ispermanent |
| `"isPermanent" = true` | ❌ Cannot infer common argument type Utf8 = Boolean |
| `` `isPermanent` = true `` | ✅ |

## 新建表的 embedding 必须是 FixedSizeList(Float32)

用 dummy 行推断类型时：普通 JS 数组 → `List<Float64>`，`Float32Array` → 1024 个 Float64 组成的 `Struct`。两种都建不出向量索引（`no indices supported for the field embedding`）。正确做法是带显式 schema：

```ts
await conn.createTable(name, makeArrowTable([dummyRow], { schema: buildMemorySchema() }));
```

`createEmptyTable(name, schema)` 在本版本会崩（apache-arrow `collectDictionaries` 读 undefined），别用。

**显式 schema 的 dummy 行必须带齐所有字段**：少一个 Int64 字段（如 `validAt`）会报 `Need at least 8 bytes in buffers[0] in array of type Int64, but got 0`。Int64 列在 dummy 行里用 `BigInt(0)`，普通写入用 JS number。

## 写路径的坑：addColumns 的 NULL、update 的 values/valuesSql、openTable 的错误信息（2026-12-15 实测）

### addColumns 补 nullable 列必须 `CAST(NULL AS string)`

```ts
await table.addColumns([{ name: 'subject', valueSql: 'NULL' }]);
```

这样建出来的列类型是 **Null**（不是 Utf8），之后往里写 null 直接失败。正确的写法：

```ts
await table.addColumns([{ name: 'subject', valueSql: 'CAST(NULL AS string)' }]);
```

实测得到 `Utf8 nullable: true`，可以正常写入 null。补列后先 `(await table.schema()).fields.find(f => f.name === 'subject')` 确认类型，别假设。

### update：`values` 是字面量，表达式必须用 `valuesSql`

```ts
// ❌ usageCount 会被写成字符串 "usageCount + 1"
await table.update({ where, values: { usageCount: 'usageCount + 1' } });

// ✅
await table.update({ where, valuesSql: { usageCount: 'usageCount + 1', lastUsedAt: String(now) } });
```

数组/向量列（embedding、tags…）两种写法都不能 update，只能 delete + add 或 mergeInsert。改完 `update` 一定要写一个集成测试读回来核对：标量列变了、embedding/tags 没被清掉。

### openTable 失败 ≠ 表不存在

`try { openTable } catch { createTable }` 会把真错误埋掉：随后建表又因同名表已存在而失败，看到的是完全无关的报错。缺失表的原文实测是 `Table 'nope' was not found`，按消息判断再决定建表：

```ts
export function isTableNotFound(error: unknown): boolean {
  const msg = String((error as Error)?.message ?? error).toLowerCase();
  return msg.includes('not found') || msg.includes('does not exist') || msg.includes('no such table');
}
```

## .gitignore 的 `data/` 会误伤 src/data/

仓库 .gitignore 里一行 `data/` 同时忽略了 `src/data/`，导致 `src/data/memory.ts`、`memory-store.ts` 这类源码根本没进版本控制（改了半天却提交不上去）。用 `git add -f` 纳入，或把规则改成 `/data/`。

## 参考资料

- LanceDB 文档: https://lancedb.github.io/lancedb/
- Apache Arrow JS: https://arrow.apache.org/docs/js/
- GitHub Issue: https://github.com/lancedb/lance/issues
