# 大强记忆系统代码审计（2026-07-16）

## 审计范围
`~/Project/memory-system/` — ~8430 行 TypeScript，19 个源文件。

## 已修复问题

| # | 级别 | 问题 | 修复方式 |
|---|------|------|----------|
| 1 | 🔴 | config/index.ts 默认引用 MiniMax（弃用模型） | 改为 agnes-2.0-flash，gateway 端口 18789 |
| 2 | 🔴 | EVENT_PATTERNS 在 event-store.ts 和 event-extractor.ts 重复定义 | 抽取到 src/data/event-patterns.ts 共享模块 |
| 3 | 🔴 | DreamLoop 过期碎片清理 O(n×m) 全表扫描 | 预加载 Set + 批量查询信号统计 |
| 4 | 🟡 | Memory.layer 大量 (as any) 类型断言 | Memory 接口新增 layer?: number |
| 5 | 🟡 | EmbeddingService 缓存不是真正 LRU | Map 头部淘汰 + 命中时移到末尾 |
| 6 | 🟡 | embedBatch 失败静默推零向量 | console.warn + failedCount 计数 |
| 7 | 🟢 | skill-extractor.ts:61 正则未终止 | 去掉无意义的 replace 调用 |

## 未修复但已知

| # | 级别 | 问题 | 影响 |
|---|------|------|------|
| 8 | 🟡 | LLM 请求体硬编码 system prompt | 用户无法自定义 system prompt（llm.ts:256） |
| 9 | 🟡 | L4 晋级摘要 / L3 恢复静默失败 | 降级有 warn/error 但不重试（已改善，见下） |
| 10 | 🟡 | cron.log 1MB+ 无定期清理 | 磁盘占用 |
| 11 | 🟢 | FragmentStore 缓存只在 add() 后清除 | 实际检查：addBatch/markDreamed/markExpired/resetDreamTags 都已清缓存，此条误报 |

## Round 2 追加修复（2026-07-16 后续）

| # | 级别 | 问题 | 修复方式 |
|---|------|------|----------|
| 12 | 🟡 | 飞书通知 gateway 不可达时静默失败 | cron-dream.ts 加 dream_report.log 落盘兜底 |
| 13 | 🟡 | Pruner signalBoost Math.max(-2, ...) 永远到不了 -2 | 改为 Math.max(-1, Math.min(2, bonus))，与注释一致 |
| 14 | 🟢 | getStats() 全量加载记忆算行数 | 改用 count() + 近似估算 memoryCount * 3 |
- DREAM_MEMORY.md: 1109 行, 100 条记忆
- refined_memory.lance: 正常
- archived_memory.lance: 正常
- raw_fragments.lance: FTS 索引正常
- cron.log: 981KB (~30 天 Dream Loop 记录)
- 最近一次 Dream Loop: 2026-07-16 03:00, 处理 2 碎片 → 3 新记忆
