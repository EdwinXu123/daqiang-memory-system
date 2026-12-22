# Dream 零产出（0 条记忆）故障：根因、修复与恢复

## 症状

dream_events CSV 里出现 `consolidate_summarize input=N → output=0` 且 `l2_add added 0`，
但 `mark_dreamed` 照样显示 completed OK —— 一整夜的碎片被标成"已处理"，静默丢数据。

判据：`grep -h "batch_end" data/dream_events_2026*.csv | grep "added 0"`
历史上 14 天里有 4 天踩中（11-03/11-05/11-08/11-13）。

## 根因（2026-11-13 确证）

本地 Qwen3.5-4B 在长 prompt（约 7k~16k 字符、20+ 碎片）下偶发输出**括号错位**的 JSON：

```json
{ "entries": [ {...}, {...},
    [ "对话流水账"]
      "2026/11/12 上午 - ..."
    ] }
```

- `JSON.parse` 失败 → 旧兜底 `parseMemoryEntriesFallback` 只会匹配 markdown 列表（`- ` / `1. `），对 JSON 结构无效 → 返回 `[]`
- `consolidate()` 返回空数组，但不是异常
- `dreamloop` 只对**异常**做跳过处理，空数组走正常路径 → `markDreamed` + 推进 checkpoint
- 结果：碎片 `is_dreamed=true`、L2 零新增，且 cursor 已越过 → 永远不会重跑

验证方法：`~/.omlx/logs/server.log` 里搜 `generated text:`，能拿到模型原始输出。

## 修复（commit 9fb0fba，src/dreaming/consolidate.ts + dreamloop.ts）

1. **JSON 抢救**：严格 parse 失败后，`extractBalancedBlocks()` 扫描配平的 `{...}` 块，
   逐个 `JSON.parse`，是记忆条目就收；块自身坏了就递归进内部找完好的子条目。
   实测昨晚那份坏 JSON 救回 5/5 个完好条目（第 6 条结构本身已破坏，救不回）。
2. **空结果重试**：`summarizeFragments` 里非空碎片产出 0 条 → 追加"严格 JSON"提醒重问，最多 2 次。
   事件记 `consolidate_summarize_repaired`，llm_api_log 记 `summarize_retry1/2`。
3. **零产出守卫**：重试后仍 0 条 → `markFailed`（park，不 markDreamed、不推进 cursor）、
   打 `zero_output` 事件、batch_end 记 `added 0`。碎片留在 L4，不进流水线防死循环。

旧代码行为对比：0 条 → 仍 markDreamed 22 条 → 数据静默丢失。

## 恢复被 park 的碎片

park 后 `is_failed=true`，不会被自动重跑（防死循环）。要捞回来：

```js
const { getMemorySystem } = require('/Users/edwin/Project/memory-system/dist');
(async () => {
  const ms = await getMemorySystem();
  const all = await ms.fragments.getAll();
  const ids = all.filter(f => f.isFailed).map(f => f.id);   // 按需加时间窗过滤
  await ms.fragments.resetDreamTags(ids);                   // is_dreamed=false, is_failed=false
  console.log('恢复', ids.length, '条');
  await ms.close();
})();
```

然后 `cd ~/Project/memory-system && node force-dream.js` 重跑。

## 手工核账

```bash
cd ~/Project/memory-system/data
tail -20 dream_events_$(date +%Y%m%d).csv        # 看 summarize output 与 l2_add
tail -5  llm_api_log_$(date +%Y%m%d).csv         # 看 status=200 / retry 次数
```

正常一次运行（28 碎片）：summarize 11 → merge 11 → contradiction 7 → dedup 5 → L2 写入 2
（其余被 MemoryStore 语义查重拦下，sim≈0.95），耗时约 3 分钟 / 5 次 LLM 调用。

## 注意

- `dist/` 是 `tsc` 产物：改 `src/` 后必须 `npx tsc`，否则 cron（`dist/cron-dream.js`）跑的还是旧代码
- dream 只在异常路径跳过；**空数组不是异常**，任何"静默 0 产出"都值得单独加守卫
