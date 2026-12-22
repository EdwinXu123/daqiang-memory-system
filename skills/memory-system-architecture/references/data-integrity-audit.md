# 数据一致性审计手册（2026-10-24 深挖）

代码审查只能发现"逻辑写错了"；**数据审计发现的是"代码悄悄写脏了"**。
这一轮只换了角度——不读代码，直接比对表里的数据，挖出 4 个代码审查漏掉的问题。

适用场景：用户问"还有其他问题吗"、系统"看起来正常但用户感觉不对"、定期健康检查。

---

## 一、表行数 ≠ 记忆数（必须按 ID 去重）

`countRows()` 返回的是**记录数**，不是**记忆数**。同一 ID 可以存在多份。

### 诊断脚本

```javascript
// 按 id 分组，统计重复组数与多出条数
const path = require('path');
const lancedb = require('@lancedb/lancedb');
const DB = path.join(__dirname, '..', 'data', 'raw_fragments_db.lance');

const db = await lancedb.connect(DB);
for (const t of ['refined_memory', 'archived_memory']) {
  const tbl = await db.openTable(t);
  const rows = await tbl.query().select(['id']).toArray();
  const m = {};
  rows.forEach(r => m[r.id] = (m[r.id] || 0) + 1);
  const dup = Object.entries(m).filter(([, v]) => v > 1);
  const extra = dup.reduce((s, [, v]) => s + v - 1, 0);
  console.log(`${t}: 总 ${rows.length}, 唯一 ID ${Object.keys(m).length}, 重复 ${dup.length} 组, 多出 ${extra} 条`);
  dup.slice(0, 5).forEach(([k, v]) => console.log('   ' + k + ' x' + v));
}
```

### 2026-10-24 实测

| 表 | 记录数 | 唯一 ID | 重复组 | 多出 | 结论 |
|---|---|---|---|---|---|
| refined_memory | 895 | 895 | 0 | 0 | 干净 |
| archived_memory | 259 | 186 | 34 | **73** | 28% 冗余 |

同一条被存 2–3 份：`1655907c`（越南出差）x3、`7491d5b2` x3、`06aef424` x3。

### 根因：L3 的 add() 纯插入不查 ID

`src/data/archive.ts:53-77`

```typescript
async add(options: AddArchiveOptions & { id?: string }): Promise<string> {
  const id = options.id || crypto.randomUUID();
  // ... 组装 archive
  await (await this.db.getArchiveTable() as any).add([archive]);  // ← 只 add，不查重
  this.cache = null;
  return id;
}
```

注释写着"复用原 ID 去重"，但代码只是 `id = options.id || uuid` —— **复用 ID 不等于去重**，同 ID 照样插两条。
降级 → 恢复 → 又降级，每次一条，几次下来就 3 份。

`addBatch()`（:96）同样无查重。

### 修法

`add()` 里先 `getById(id)`，命中就跳过（或 `table.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll()`）。
注意 `mergeInsert` 在 0.10.0 上可用性需实测，保守用 `getById` + return。

配套清理：删重复只保留 `demotedAt` 最新（或 `score` 最高）那条，删前备份。

---

## 二、零向量：真记忆变"瞎子"

### 机制（已知）

`src/embedding/index.ts:85-88`

```typescript
} catch (e: any) {
  // console.warn(...)
  results.push(new Array(this.options.dimensions).fill(0));  // 失败静默写 0
}
```

失败不标记、不重试、无字段可查 → 事后无法区分"没算成功"和"真没算"。

### 危害（本轮新增证据）

清理后复查，**唯一 ID 只有 4 个**，但全是真的：

```
[8分] Another test memory about Agnes API   id=test-2                 ← 测试数据
[5分] 大哥喜欢用 TypeScript                  id=3473888e-...
[8分] 大哥今天喝了30瓶水                      id=a7a0acf2-...
[7分] 大哥上周去越南出差了                    id=1655907c-...
```

向量全 0 意味着**只走 FTS 关键词能捞到**，语义检索永远不命中：
搜「喝水」找不到「喝了 30 瓶水」，搜「技术偏好」找不到「喜欢用 TypeScript」。

用户视角：这几条记忆等于不存在。

### 排查 / 修复

```bash
node scripts/check-zero-vectors.js      # 汇总计数（3 张表）
node scripts/inspect-zero-vectors.js    # 逐条看内容 + id（本轮新增）
```

修零向量不能只 `update()` —— `values` 只收字面量，FixedSizeList 更新会报
`Only arrays of literals are supported`。要么 delete + add（换 id，`sourceFragments` 会断），
要么整表重建。更稳的做法：**在 `embedBatch` 失败时重试 + 失败条目标记 `embeddingFailed: true`**，让做梦时补算。

---

## 三、做梦进程静默死亡

### 现象

`data/dream_events_20261023.csv` 尾部：

```
2026-10-23 03:05:44.109,batch_end,5,50,processed 50 → added 1 memories
2026-10-23 03:05:47.176,query_fragments,,50,found 50 undreamed fragments
2026-10-23 03:05:47.176,batch_start,6,50,batch 6 started
2026-10-23 03:05:47.227,consolidate_start,1792695947227,50,consolidation started
<EOF>   ← 没有 batch_end 6，没有 process_end
```

当晚 50 条碎片没炼，直到 10/24 03:00 才补上。

### 判据链（缺一条都别下结论）

```bash
# 1. 有没有收尾记录
grep -E "process_start|process_end" data/dream_events_YYYYMMDD.csv

# 2. 断在哪一步（batch_end 正常 vs consolidate_start 后断裂）
tail -10 data/dream_events_YYYYMMDD.csv

# 3. LLM 最后调用时间，与断裂点对齐说明死在 LLM 前后
tail -2 data/llm_api_log_YYYYMMDD.csv

# 4. 有没有崩溃报告 —— 没有 = 不是崩溃，是被 SIGTERM / 挂起 / 宿主会话被清
ls -lt ~/Library/Logs/DiagnosticReports/ | grep -i "node\|dream"

# 5. 同时段有没有睡眠唤醒
pmset -g log | grep "YYYY-MM-DD 03:" | grep -E "Sleep|Wake|DarkWake"
```

本轮结论：LLM 最后一条 `03:05:44 status=200`（成功），dream_events 断在 `03:05:47`，
**无 node 崩溃报告**，无边车睡眠记录 → 不是崩溃退出，是进程被清掉。

顺带排除的伪线索：`~/Library/Logs/openclaw/gateway.log` 同时段有 agnes 调用，但那是
大强自己在聊天（云端 agnes-3.0-flash），memory-system 用的是本地 `Qwen3.5-4B-MLX-4bit`，
两码事，别混。

### 架构含义

- "防挂死"（`DREAM_MAX_CONSECUTIVE_FAILURES` / `DREAM_MAX_DURATION_MIN` / 看门狗）只解决**卡在循环里出不来**
- 解决不了**进程直接消失**
- 兜底靠 checkpoint 续传，但**没有告警** —— 死一天就少炼一天，只能人工翻 CSV 才发现
- 所以真正缺的是**做梦结果告警**（应有 `process_end` 而缺失 → 通知）

---

## 四、诊断陷阱（本轮实际踩过）

### 1. `tail` 取样会骗你

先 `tail -12` 过滤 `process_start|process_end`，只看到 `08:24 / 08:52 / 08:59` 三次
手动 force 跑，于是判断"今天 03:00 自动做梦没跑"。

实际 `grep process_start` 全量结果：

```
2026-10-24 03:00:39.131,process_start,,,force=true
2026-10-24 08:24:30.458,process_start,,,force=true
...
```

**03:00:39 准点跑了**，只是被 tail 的 12 行窗口截掉。

> 判断"有没有跑/有没有出现"，永远 grep 全量。tail 只适合看"最后发生了什么"。

### 2. `find ~ -name X` 会超时

`find ~ -name DREAM_MEMORY.md -maxdepth 4` 扫全盘，300 秒超时（exit 124）。
L1 路径直接从代码取：`src/config/index.ts` 的 `MEMORY_MD_PATH` → 项目根 `DREAM_MEMORY.md`。

### 3. L1 行数不能当容量判据

`DREAM_MEMORY.md` 1129 行，第一反应是"超了 `pruner.maxMemoryLines = 200` 五倍多"。

看文件头部才对：

```
**记忆数量**: 101
**最大容量**: 100
```

这是 `MemoryMDStore` 生成的，101 条 × ~11 行/条 ≈ 1129 行，**完全正常**。
`pruner.ts` 的 `maxMemoryLines: 200` 是**做梦时裁 L0/L1 摘要**的另一套逻辑，跟这个文件无关。

> 别用行数推断容量，读文件头部的元信息。两个同名概念（L1 摘要 vs L1 热缓存文件）容易搞混。

唯一瑕疵：101 > 容量 100，差 1 条，可以忽略。

### 4. 判断"修复后有没有新错误"

不能只看"日志里还有没有 `Not connected`"（旧的永远在）。正确算法：

```bash
grep -c "Not connected" ~/.openclaw/logs/memory-hook.err.log   # 总数：50
grep -n "Not connected" ... | tail -1                           # 最后一次行号：1099
wc -l < ~/.openclaw/logs/memory-hook.err.log                    # 总行数：1189
```

总行数 1189 > 最后错误行 1099 → 修复后日志继续在写、但没再出现该错误。

### 5. 测试数据清理要覆盖中英文

L2 残留 `[test-2] Another test memory about Agnes API` —— 清理正则只认中文"测试"。
可复用规则：
- 中文：`测试|自检|健康检查`
- 英文：`^test\b|test content|another test`
- ID 模式：`^test-\d+$`
- 但**仍然只删"内容本身是测试动作"的短记录**（≤40 字），含技术信息的一律留

### 6. 别把"环境症状"当结论

`[Table and inner RecordBatch schemas must be equivalent]` 6 次出现在日志早期，
是连接半死状态的连带症状；修完 `ensureConnected()` 后没再出现。
检查这类"历史遗留错误"先看行号落在修复点之前还是之后。
