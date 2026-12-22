# L2 整表迁移与向量完整性

场景：用一次全量做梦的产物替换真库 L2（或其他表之间的搬运）。按顺序做，每步都验证。

## 0. 前置
- 先确认没有进程持有库：`lsof <dataDir>` 为空。hook 常驻进程（`com.xu.memory-hook`）平时并不持有连接，不必为它停服。
- 真库只读部分（L4、L3）不要动；破坏性验证一律在副本上做。

## 1. 备份（可整表还原）
```bash
mkdir -p ~/.hermes/backups/<原因>-<日期>
cp -R ~/Project/memory-system/data/raw_fragments_db.lance/refined_memory.lance ~/.hermes/backups/<原因>-<日期>/
```
还原 = 停掉持有的进程后把这个目录拷回去。

## 2. 预检（只读）
- 两边 `schema()` 的列名逐项比对，不一致就停（不能静默丢列）。
- `sourceFragments` 指向的碎片 id 在真库 L4 里是否都存在；大量孤儿说明源库是在别的副本上跑的，要先想清楚。
- `countRows()` 两边都记下。

## 3. 替换：delete + add
```js
await table.delete('id IS NOT NULL');
await table.add(rows);            // rows 见下一条，不能直接喂 query().toArray() 的原样行
```

## ⚠️ 必踩的坑：Arrow Vector 直接写回 → embedding 全变 NaN
`query().toArray()` 读回的 `embedding` 是 Arrow 的 `Vector` 对象，原样 `add()` 回去不报错，但每一维都写成 NaN。后果是向量检索全废、只有 FTS 还能用，而且 **`createIndex('embedding')` 会以一个看不懂的 panic 失败**：
```
thread 'tokio-runtime-worker' panicked at lance-linalg ... kmeans.rs: called `Option::unwrap()` on a `None` value
```
看到这个 panic 先查向量里有没有 NaN，别以为是行数太少或分区参数问题。

正确写法（写完立刻校验）：
```js
const rows = raw.map(r => ({ ...r, embedding: Array.from(r.embedding) }));
// 校验：
for (const r of check) for (const v of r.embedding) if (!Number.isFinite(v)) { bad++; break; }
```
同样规则适用于任何 FixedSizeList 列（tags / sourceFragments 这类 List 列若也要写，同样转普通数组或走 db-utils 的 parse 函数）。

## 4. 重建向量索引（delete+add 会连带删掉它）
```js
await table.createIndex('embedding', { numPartitions: Math.min(100, Math.max(10, Math.floor(Math.sqrt(rowCount)))) });
```
验证：`(await table.listIndices()).map(i => i.name + ' (' + i.indexType + ')')` 里要有 `embedding_idx (IvfPq)`。只剩 `content_idx (BTree)` 说明向量索引丢了，检索会退化成全表扫描。

## 5. 重建 L1 热缓存
L1 不会自动同步，需要显式调用：
```js
const ms = await createMemorySystem(loadConfig());
const md = ms.memoryMD;              // 运行时属性名为 memoryMD
await md.syncFromLayer2();
await md.flush();
```
日志会出现 `[MemoryMD] Synced N memories from Layer 2` 与 `已保存 N 条记忆到 .../DREAM_MEMORY.md`。

## 6. 验收
- `countRows()` 等于预期条数；id/content 与源库逐行对照（期望：不一致 0、缺失 0、多出 0，别只抽一条）。
- 非有限值行数 = 0，向量范数全为 1（归一化正常），向量索引存在。
- **自检索**：抽 10 条，拿它自己的 embedding 去 `vectorSearch`，自己应排第一（实测 10/10）。这条同时验证向量、索引和读路径，比只看索引名存在更硬。
- 把迁移后的库复制到 scratch，用同一批真实问题跑 `retrieve(q, 5)`，与迁移前的记录逐题对照。**对照脚本先断言两边的库路径不同**：把旧库和新库都指向同一个副本时，两边输出必然一模一样，看起来「完全一致、验证通过」，实际上是在拿自己跟自己比。路径写错了不会报错，只会静默给出假阳性。
- 改了 hook 侧代码就 `kill -TERM <pid>`，launchd 会拉起新进程，`launchctl list | grep memory-hook` 确认新 PID。

## 7. 汇报口径
给出：备份路径（可还原）、替换前后条数、修过的问题、索引与 L1 状态、检索抽检结论。不要只说「迁移完成」。
