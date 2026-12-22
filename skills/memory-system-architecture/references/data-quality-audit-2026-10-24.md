# 数据质量审计发现（2026-10-24）

清理测试碎片之后换角度复查的数据层问题。**这些都是"代码看着没问题、数据里有毛病"的类型**，靠读代码发现不了，必须实测表内容。

## 1. L3 archived_memory 有 28% 是重复记录

```
总记录 259 条  →  唯一 ID 只有 186 个
34 组重复，多出 73 条
同一条记忆最多存了 3 份（如 1655907c 越南出差）
```

### 根因
`src/data/archive.ts` `ArchiveStore.add()`：

```typescript
const id = options.id || crypto.randomUUID();  // 注释写着"复用原 ID 去重"
await (await this.db.getArchiveTable() as any).add([archive]);   // ← 但这里是纯插入
```

注释声称去重，实际只做到"复用同一个 ID"，`table.add()` 是纯追加，**从不检查该 ID 是否已存在**。同一条记忆被反复降级 / L3 恢复后又降回去，就会堆成多份。

### 修法
`add()` 写前先 `getById(id)`，命中则跳过（或 update）。`addBatch()` 同理需要按 ID 预筛。

### 检测命令
```bash
node -e "
const path=require('path');const lancedb=require('@lancedb/lancedb');
(async()=>{const db=await lancedb.connect(path.join(__dirname,'data','raw_fragments_db.lance'));
for(const t of ['refined_memory','archived_memory']){
const rows=await (await db.openTable(t)).query().select(['id']).toArray();
const m={};rows.forEach(r=>m[r.id]=(m[r.id]||0)+1);
const dup=Object.entries(m).filter(([k,v])=>v>1);
console.log(t, rows.length, '条 /', Object.keys(m).length, '唯一 / 多出',
  dup.reduce((s,[,v])=>s+v-1,0), '条');}})();"
```

## 2. 真记忆的向量是 0，等于"瞎的"

```
refined_memory   3 条零向量（0.34%）
archived_memory  7 条零向量（2.70%）
raw_fragments    1 条（0.01%）
```

受影响的是**真实记忆**，不只是测试数据：
- "大哥喜欢用 TypeScript"
- "大哥今天喝了30瓶水"
- "大哥上周去越南出差了"

向量全 0 意味着**向量检索永远不命中**，只能靠 FTS 关键词精确撞上才捞得出来。搜"类型偏好""喝水"这类近义词会被完全漏掉。

### 根因
`src/embedding/index.ts:88`：

```typescript
} catch (e: any) {
  results.push(new Array(this.options.dimensions).fill(0));   // 失败就写 0，不吭声
}
```

embedding 服务忙 / 没起来时静默写 1024 个 0，无标记、不重试、不计数。

### 修法方向
- 写入前检测全 0 → 打 `embedding_failed` 标记（或跳过入库等下次重试）
- 定时任务扫描零向量条目重新 embedding
- 检索时对零向量条目降低权重或只走 FTS，避免它们污染向量结果

### 检测命令
`scripts/check-zero-vectors.js`（已建）。**必须连 `data/raw_fragments_db.lance`，不是 `data`** —— 连 `data` 会显示所有表 0 条，容易误报"数据全丢"。

## 3. 做梦进程静默死亡，没有告警

```
10/23 03:00:08  process_start
10/23 03:05:47  第 6 批 batch_start ← 到此为止
（无 process_end，无崩溃报告，无任何日志）
```

- `~/Library/Logs/DiagnosticReports/` 下**没有** node 崩溃报告 → 不是 SIGSEGV/SIGABRT，是进程被终止或消失
- LLM 日志最后一条是 03:05:44 成功（200），之后第 6 批的 LLM 调用连记录都没有
- 10/23 那 50 条碎片没炼完，直到 10/24 03:00 才补上（断点续传生效）

**关键结论**：防挂死（连续失败上限 + 总时长上限）救不了"进程直接消失"这种。这类只能靠**外部告警** —— 做梦超时未写 `process_end` 就发通知。目前没有任何机制知道它死了，只能人工翻 CSV。

### 怎么判断某天做梦是否完整
```bash
grep -cE "process_start|process_end" data/dream_events_YYYYMMDD.csv
# 两个数字应该相等；start 多一个 = 那天没跑完
```

## 4. 测试数据清理漏了英文 `test`

中文规则（`^测试`、`系统自检`、`健康检查测试`）会漏掉：

```
[test-2] Another test memory about Agnes API    ← 8 分，混在 L2 高分区
```

清理正则要同时覆盖：`^test\d*[-_ ]`、`Another test memory`、`test content`、`test \d+`。

## 5. L1 的 1129 行不是超标

`DREAM_MEMORY.md` 1129 行看着吓人，实际是 **101 条记忆 × 约 11 行/条**（标题 + 评分 + 标签 + 访问次数 + 最后访问 + 正文）。

`pruner.ts` 的 `maxMemoryLines: 200` 是**做梦时裁 L0/L1 摘要**用的另一套逻辑，跟 `MemoryMDStore` 生成的文件行数无关。别看到 1129 行就去"修"。

唯一的小瑕疵：文件头写 `记忆数量 101 / 最大容量 100`，超了 1 条。

## 复查口径（重要）

审这类问题**不能只看代码**，必须三件事对照：
1. 代码里的意图（注释说什么）
2. 表里的实际数据（行数、唯一性、向量是否为零）
3. 运行记录（dream_events CSV、hook err log、DiagnosticReports）

上面 5 个问题里，有 4 个是"代码看着对、数据不对"—— 只读代码永远发现不了。
