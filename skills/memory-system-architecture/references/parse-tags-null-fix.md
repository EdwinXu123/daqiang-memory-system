# parseTags() 过滤 null 值修复

## 问题描述

LanceDB 的 `makeArrowTable()` 推断 schema 时，tags 列被创建为 nullable list。当插入包含 null 值的数据时，Arrow 允许存储 null，但后续读取时会出现 `[null]` 或 `[null, null]` 这样的异常 tags。

## 根因

```typescript
// lancedb.ts - initMemoryTable() 创建表时
const dummyData = [{
  tags: ['x'],  // 用字符串占位
  // ...
}];
const table = await conn.createTable('refined_memory', dummyData);
```

LanceDB 推断 `tags` 为 `list<utf8>`（nullable）。当后续添加数据时，如果 tags 为空数组 `[]`，Arrow 可能生成 null 值。

## 修复方案

在 `src/data/db-utils.ts` 的 `parseTags()` 中添加过滤：

```typescript
export function parseTags(tags: any): string[] {
  if (Array.isArray(tags)) {
    return tags.filter((t: any) => t !== null && t !== undefined && t !== '');
  }
  if (typeof tags?.toArray === 'function') {
    const arr = tags.toArray();
    return arr.filter((t: any) => t !== null && t !== undefined && t !== '');
  }
  if (typeof tags === "string" && tags) {
    try {
      const parsed = JSON.parse(tags);
      return Array.isArray(parsed) ? parsed.filter((t: any) => t !== null) : [];
    } catch {
      return tags.split(",").map((t: string) => t.trim()).filter((t: string) => t !== '');
    }
  }
  return [];
}
```

## 验证

```bash
cd ~/Project/memory-system
node -e "
const { MemoryStore, LanceDBClient } = require('./dist');
(async () => {
  const db = new LanceDBClient({dbPath: 'data/raw_fragments_db.lance'});
  await db.connect();
  const store = new MemoryStore(db);
  const memories = await store.getAll();
  const badTags = memories.filter(m => m.tags?.includes(null));
  console.log('tags含null:', badTags.length, '条');
})();
"
```

期望输出：`tags含null: 0 条`

## 相关修复

- 同时修复了 `parseSourceFragments()` 的类似过滤逻辑（已包含在同一个 patch 中）

## 日期

2026-08-24
