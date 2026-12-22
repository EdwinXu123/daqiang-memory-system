# 数据去重清理脚本

## 背景

2026-08-24 发现大强记忆系统中存在重复记录：
- "大哥喜欢用 TypeScript" × 2
- "测试记忆系统完全正常" × 2
- '{"content": "测试修复后能否保存"}' × 2

共删除 3 条重复记录（29 → 26 条）。

## 去重逻辑

```typescript
const { LanceDBClient } = require('./dist/data/lancedb');

(async () => {
  const db = new LanceDBClient({ dbPath: 'data/raw_fragments_db.lance' });
  await db.connect();
  const memTable = await db.getMemoryTable();
  const rows = await memTable.query().toArray();
  
  // 按 content 前 50 字符分组，保留 updatedAt 最新的
  const contentMap = new Map();
  rows.forEach(r => {
    const key = r.content?.substring(0, 50);
    const existing = contentMap.get(key);
    if (!existing || r.updatedAt > existing.updatedAt) {
      contentMap.set(key, r);
    }
  });
  
  const uniqueRows = Array.from(contentMap.values());
  console.log('去重前:', rows.length, '条');
  console.log('去重后:', uniqueRows.length, '条');
  console.log('删除:', rows.length - uniqueRows.length, '条');
  
  // 删除重复项
  const toDelete = [];
  const seen = new Set();
  rows.forEach(r => {
    const key = r.content?.substring(0, 50);
    if (seen.has(key)) {
      toDelete.push(r.id);
    } else {
      seen.add(key);
    }
  });
  
  for (const id of toDelete) {
    await memTable.delete(`id = '${id}'`);
  }
  console.log('✅ 已删除', toDelete.length, '条重复记录');
})();
```

## 运行方式

```bash
cd ~/Project/memory-system
node scripts/dedupe-memories.js  # 未来可以做成脚本
```

## 注意事项

1. **去重键**：使用 `content.substring(0, 50)` 作为键，可能误判不同内容的相似开头
2. **保留策略**：保留 `updatedAt` 最新的记录
3. **执行时机**：建议在 DreamLoop 运行前执行，避免重复整合

## 相关

- 见 `references/parse-tags-null-fix.md` 获取 tags 过滤修复
- 见 `SKILL.md` 获取 LanceDB schema 兼容性说明
