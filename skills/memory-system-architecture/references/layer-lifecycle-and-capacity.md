# L1 / L2 / L3 的生命周期与容量真相

回答「L2 上限是不是太小 / 记忆是不是丢了 / 为什么才 1800 多条」之前先读这份。结论都有一个前提：**分层不是丢数据**。

## L1 = L2 的精选快照（100 条），不是全量镜像

`MemoryMDStore.syncFromLayer2()` 每次都从 L2 的 `getAll()` 重新选 100 条（`maxMemories`）：

1. 24 小时内新记忆，按 score 取前 30
2. 上一轮 L1 里 accessCount 最高的 20 条（计数跨同步继承，不重置）
3. 剩余名额用全库按 score 排序的 Top 补满

每条只存 `id/content/score/tags/accessCount/lastAccessed/createdAt/updatedAt`，**没有 embedding**，落在 `DREAM_MEMORY.md` + 内存 Map。所以 L1 与 L2 的文字内容一致，但多了 L2 没有的运行时字段（accessCount/lastAccessed）。

## L2 的 2000 上限至今没有真正触发过

`DREAM_L2_MAX_COUNT`（默认 2000）只在 `currentMemories.length > L2_MAX_COUNT` 时才降级 200 条。实际库 L2 长期 1800–1950，**从没溢出**；L3 里归档原因 `L2 容量治理` 的记录数为 **0**。

所以「2000 是不是太小」的正确回答是：它还没卡过任何东西。真要担心，先看 L3 的回捞频率和 L2 实际行数，不要凭数字大小下结论。成本上放大也不心疼：1024 维 float32 ≈ 4KB/条，4000 条 ≈ 16MB。

## L3 曾全是 L1 挤出的副本（已修）

旧行为：`syncFromLayer2()` 发现某 id 被挤出 L1 时，把内容**复制**一份进 `archived_memory`（reason=`从 L1 缓存被挤出`），却**不从 L2 删除**。曾实测 514 条 L3 全是这个原因，其中 470 条同 id 仍留在 L2。

为什么是错的：L1 只是热缓存窗口，原件在 L2 照常可检索，副本只会让 L3 检索重复命中、回捞空转（`restoreFromLayer3()` 查到 L2 已有就 return，副本永远留着）。

已修：代码删掉这段归档；线上库先备份再清理（只删同 id 确实在 L2 的），L3 514 行 → 35 行 / 35 个 id。**L3 的条数不代表丢失的知识**，也别拿它当「降级了多少」的证据。真正的 L3 来源只剩两类：容量治理降级和失效记忆 7 天后归档（`已失效：被新事实取代`）。

## archive 表不按 id 去重

`archiveStore.add()` 是纯追加：同一个 id 可以有多行（实测一个 id 有 8 行）。清理时按 id 分组、每组留一行，行数 ≠ 唯一 id 数。剥 JSON 壳只处理「单字段壳」（`{"content": ...}`），多字段对象剥了会丢键名、更难读，保留原文。

## 恢复路径的真实行为

`restoreFromLayer3(archive)`：L2 没有 → `memories.add({ skipSemanticDedup: true })`（否则会跟 L3 里的自己判重复）→ 成功后 `archives.delete(id)` → 标 L1 脏。**复用原 id**，成功后 `[MemorySystem] L3 恢复回 L2: <id>` 打到 stdout。

## 为什么日志里查不到恢复次数

Hermes 的 daqiang 插件（`~/.hermes/plugins/daqiang/__init__.py`）用 `subprocess.run(...)` 调 CLI 并**只取 stdout 解析**，日志行被丢弃 → `gateway.log` / `gateway.error.log` 里 grep `L3 恢复回 L2` 永远是 0（除非命中自己以前打过的字符串）。想量化恢复，得在副本库上跑检索并统计，别从日志下结论。

## 查实数的脚本骨架

```js
const db = await lancedb.connect('/Users/edwin/Project/memory-system/data/raw_fragments_db.lance');
const t = await db.openTable('archived_memory');
const rows = await t.query().toArray();
// reason 分布 = 判断 L3 到底是被谁塞满的最直接证据
```

只读连接即可，gateway 正在写也不影响查询。
