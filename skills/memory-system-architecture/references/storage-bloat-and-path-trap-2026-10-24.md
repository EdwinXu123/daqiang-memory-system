# 存储膨胀与库路径陷阱（2026-10-24 二轮审查）

> 这份文件记录 2026-10-24 第二轮代码审查（"还有其他什么问题"）的新发现。
> 第一轮的三个修复（做梦防挂死 / L2 容量治理 / L1 同步去重）已写进 SKILL.md 的
> 「稳定性与容量治理（2026-10-24 修复）」一节，这里不重复。

---

## 1. ⚠️ 最大的坑：dbPath 是整库根目录，不是「碎片表」

`src/config/index.ts`：

```ts
const DATA_DIR = path.join(__dirname, "..", "..", "data", "raw_fragments_db.lance");
```

这个目录是**整个 LanceDB 库的根**，9 张表全是它下面的子目录：

```
data/raw_fragments_db.lance/
├── raw_fragments.lance/
├── refined_memory.lance/
├── archived_memory.lance/
├── fragment_signals.lance/
├── profiles.lance/
├── events.lance/
├── resources.lance/
├── skills.lance/
└── session_summaries.lance/
```

名字里带 `raw_fragments` 纯属历史遗留（最早只有碎片表建在这里，后来所有表都塞进来了）。

### 踩坑实录

写检测脚本时用 `lancedb.connect('<项目根>/data')` —— **也能连上，不报错**，因为 `data/` 下确实还有几个 `*.lance` 目录。但那些是 5-6 月的老库残留：

```
data/refined_memory.lance/     80K   版本停在 2026-05-10
data/archived_memory.lance/    80K   版本停在 2026-06-07
```

`countRows()` 全返回 0，`openTable('raw_fragments_db')` 直接报 `Table ... was not found`（那个名字是库目录名，不是表名）。**当时真的准备告诉用户"数据全丢了"。**

### 正确姿势

```js
// ① 路径从配置取，字段名是 dataDir，不是 dbPath
const { loadFixedConfig } = require('../dist/config/fixed-config');
const DB = loadFixedConfig().dataDir;   // → <项目根>/data/raw_fragments_db.lance

// ② 连上先列表名，再逐表 countRows
const db = await lancedb.connect(DB);
const names = await db.tableNames();
for (const t of names) {
  const tb = await db.openTable(t);
  console.log(t, await tb.countRows());
}

// ③ 交叉验证：项目自己的统计
//    node bin/ov.js stats → 「碎片 / 记忆 / 归档」三个数字，与脚本一致才算连对
```

真实表名是 `raw_fragments`（不是 `raw_fragments_db`）。

---

## 2. 每次启动重建索引 → 文件无限堆积

### 根因

`src/data/lancedb.ts` 的 `init()` 末尾无条件重建 6 张表的 FTS 索引：

```ts
await this.createFtsIndex("raw_fragments", "content");
await this.createFtsIndex("refined_memory", "content");
await this.createFtsIndex("archived_memory", "content");
await this.createFtsIndex("session_summaries", "content");
await this.createFtsIndex("resources", "content");
await this.createFtsIndex("skills", "content");
```

而 `createFtsIndex()` 本身**不检查索引是否已存在**：

```ts
const ftsIndex = Index.fts({});
await (table as any).createIndex(column, { config: ftsIndex });   // 每次都重建
console.log(`[LanceDB] FTS index created on ${tableName}.${column}`);
```

### 实测复现

```bash
B=$(find data/raw_fragments_db.lance/refined_memory.lance -type f | wc -l)
node bin/ov.js stats > /dev/null 2>&1
A1=$(find data/raw_fragments_db.lance/refined_memory.lance -type f | wc -l)
node bin/ov.js stats > /dev/null 2>&1
A2=$(find data/raw_fragments_db.lance/refined_memory.lance -type f | wc -l)
echo "$B → $A1 → $A2"
```

结果：

```
启动前 8932 → 启动 1 次 8940 (+8) → 再启动 8948 (+8)
```

**每启动一次，单表 +8 个文件；6 张表约 +48 个。**

### 存量症状

| 表 | 数据量 | 文件数 | 占用 | 正常应该是 |
|---|---|---|---|---|
| refined_memory | 1014 条 | 8932 | 831M | ~5M |
| archived_memory | 308 条 | 5201 | 184M | ~1.5M |
| raw_fragments | 12048 条 | 2408 | 1.8G | 数据本身大，尚可 |
| resources | **0 条** | 3750 | 15M | 0 |
| skills | **0 条** | 3750 | 15M | 0 |
| session_summaries | 26 条 | 673 | 3.7M | 很小 |

`refined_memory` 平均每条记忆占 820KB（正常 ~5KB），**膨胀约 160 倍**。

`resources` / `skills` 一条数据都没有却各 3750 个文件 —— 它们唯一的写入来源就是每次启动的索引重建，反证得很干净。

### 影响

- 磁盘：按每天 10 次启动估算，一年约 2.7G 纯垃圾
- 速度：文件越多，`openTable` 要扫的 manifest 版本链越长，启动和查询会逐渐变钝
- 备份体积：`du` 一下就知道，任何整库拷贝都被垃圾放大了

### 修法（两步，第二步要用户点头）

**第一步（安全，建议先做）** —— 建索引前查一下：

```ts
async createFtsIndex(tableName: string, column: string = "content"): Promise<void> {
  const table = this.tables.get(tableName);
  if (!table) return;

  // 已有同列索引就跳过（除非显式要求重建）
  if (process.env.REBUILD_FTS !== "1") {
    try {
      const indices: any[] = await (table as any).listIndices?.() ?? [];
      if (indices.some(i => (i.columns ?? []).includes(column))) {
        console.log(`[LanceDB] index on ${tableName}.${column} exists, skip`);
        return;
      }
    } catch { /* listIndices 不可用就当没有 */ }
  }

  try {
    const ftsIndex = Index.fts({});
    await (table as any).createIndex(column, { config: ftsIndex });
    console.log(`[LanceDB] FTS index created on ${tableName}.${column}`);
  } catch (error) {
    console.log(`[LanceDB] FTS index on ${tableName}.${column} skipped: ${(error as Error).message}`);
  }
}
```

**第二步（回收存量，不可逆）** —— LanceDB 0.18.0 提供：

```ts
// table.d.ts
abstract optimize(options?: Partial<OptimizeOptions>): Promise<OptimizeStats>;

interface OptimizeOptions {
  cleanupOlderThan: Date;   // 删掉早于该日期的所有版本（当前版本永不删）
  deleteUnverified: boolean;
}
```

```js
// 清理所有历史版本（回收索引重建产生的垃圾）
await table.optimize({ cleanupOlderThan: new Date(0) });

// 保守一点：只删 7 天前的版本
const d = new Date(); d.setDate(d.getDate() - 7);
await table.optimize({ cleanupOlderThan: d });
```

预计可回收 1G 以上。**会真正删除历史版本文件，不可逆，必须先征得用户同意。**

### 别误报：indexType 显示 BTree 不代表 FTS 坏了

```js
await tb.listIndices();
// [ { name: 'embedding_idx', indexType: 'IvfPq', columns: ['embedding'] },
//   { name: 'content_idx',   indexType: 'BTree', columns: ['content'] } ]
```

六张表的 content 索引都显示 `BTree`，看起来像"FTS 从没建成功"。但实测 `table.search('飞书', 'fts').limit(3)` 正常返回 3 条正确结果。**先测功能再下结论**，别只读元数据。

---

## 3. 零向量静默污染（低危）

`src/embedding/index.ts` 的 `embedBatch()`：

```ts
} catch (e: any) {
  console.warn(`[EmbeddingService] embedBatch 失败: ${e.message}`);
  failedCount++;
  results.push(new Array(this.options.dimensions).fill(0));   // ← 静默塞零向量
}
```

embedding 服务（`localhost:28789`，bge-m3-mlx-4bit，1024 维）挂掉时，记录照样入库，不打标记。零向量的记忆向量检索永远搜不到，只有 FTS 能碰到，而且事后分不清哪些是零向量。

### 实测（2026-10-24）

| 表 | 零向量 / 总数 | 占比 | 样本 |
|---|---|---|---|
| raw_fragments | 4 / 12048 | 0.03% | 全是 `test-*` 测试数据 |
| refined_memory | 7 / 1014 | 0.69% | `test-1`、`test-2` 等 |
| archived_memory | 10 / 308 | 3.25% | 含真实内容（"大哥上周去越南出差了"） |

现在不严重，风险在于"服务长时间挂掉 → 批量污染 → 事后无法识别"。

### 检测脚本

`scripts/check-zero-vectors.js`（项目内，本次新建）：

```bash
cd ~/Project/memory-system && node scripts/check-zero-vectors.js
```

遍历三张表的 embedding，判断是否全 0。注意脚本里的库路径必须写 `<项目根>/data/raw_fragments_db.lance`（见第 1 节）。

### 建议修法

`embedBatch` 失败时要么记 `is_failed` 标记、要么直接拒绝入库，别推零向量冒充有效数据。

---

## 4. 磁盘清理清单（都要用户点头）

### 4.1 三个 10/22 的备份（合计约 15G）

```
data/raw_fragments_db.lance.bak.dedupe.20261022082317      10G
data/raw_fragments_db.lance.bak.20261022064724            2.1G
data/raw_fragments_db.lance.bak.signals.20261022072333    2.1G
data/raw_fragments_db.lance.bak.relable.20261022083127    741M
```

10/22 做碎片去重时的备份，已观察 10 天无问题。删前建议确认最新一次做梦跑成功。

### 4.2 废弃老库残留（约 160K，量小但会误导路径）

```
data/refined_memory.lance/     80K  （版本停在 2026-05-10）
data/archived_memory.lance/    80K  （版本停在 2026-06-07）
```

留着不影响功能，但下次做诊断脚本时很容易连错库 —— 建议连同第 1 节的坑一起处理。

### 4.3 磁盘现状

删除前：`/` 228Gi 总，12Gi 已用，92Gi 可用（不算紧急，但 15G 纯垃圾没有保留理由）。

---

## 5. 本轮审查确认「暂不修」的问题

| 问题 | 位置 | 影响 | 为什么不急 |
|---|---|---|---|
| 47 处 LanceDB 写操作无并发重试 | 全项目 | 多进程同时写可能丢写 | 实际冲突频率低，出事可重跑做梦 |
| `close()` 不 flush memoryMD 防抖写 | `system.ts:close()` / `memory-md.ts:374` | 退出时丢最后一笔 L1 | L1 只是 L2 视图，下次启动自动重建 |
| `skill-extractor.ts` 死代码 + 硬编码 `/Users/edwin/Project/memory-system/skills` | `src/dreaming/skill-extractor.ts:42` | 无害但误导（该目录早不存在） | 无人调用，删不删都行 |
| 召回信号 fire-and-forget | `system.ts:426/435/443` | 可能丢一次 recallCount | 影响极小 |
| 双触发器（进程内 cron + 大强会话） | `config.dreaming.scheduledMode=on` | 潜在重复触发 | 有 `.dream_process.lock` 兜底 |
| `traceable-retrieval.ts:122` TODO | trace 缓存未实现 | 无 | 功能未启用 |

---

## 6. 本次新增的可调环境变量（补充 SKILL.md 那张表）

| 变量 | 默认 | 作用 |
|---|---|---|
| `DREAM_MAX_CONSECUTIVE_FAILURES` | 5 | 做梦连续查询失败上限，超了放弃本轮 |
| `DREAM_MAX_DURATION_MIN` | 45 | 单轮 dream 总时长上限 |
| `DREAM_MAX_RUNTIME_MIN` | 50 | cron-dream 看门狗，超时硬 exit(2) |
| `DREAM_L2_MAX_COUNT` | 2000 | L2 容量上限，超了才开始降级到 L3 |
| `DREAM_L2_DEMOTE_BATCH` | 200 | 单次最多降级条数 |

---

## 7. 教训（给下一次的自己）

1. **连库之前先对表名**。`connect()` 连错目录不报错，只会安静地给你 0 行。
2. **"数据没了"这种结论，必须有项目自己的 CLI 交叉验证**（`node bin/ov.js stats`）。这次就是靠它翻案的：脚本说 0 条，stats 说 1014 条。
3. **看到元数据异常先测功能**。`listIndices` 说 BTree，实测 FTS 查询正常 —— 差点又报一个假问题。
4. **文件数是很便宜的诊断指标**。`find <表目录> -type f | wc -l` 前后对比，一次就能证明"每次启动都在写"。
5. 自己上一轮的定位错了就**当场纠正**（这次第 3 条从"add() 每次全量同步"改成"检索路径每条晋级都全量重建"），别让错结论留在报告里。
