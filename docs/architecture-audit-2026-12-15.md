# 大强记忆系统 · 源码核对报告

- 仓库：`~/Project/memory-system`（TypeScript + LanceDB 本地嵌入式）
- 规模：`src/` 41 个文件、11,941 行；`bin/ov.js` 202 行；`scripts/` 3 个脚本
- 方法：4 路并行子代理逐文件读源码（数据层 / 做梦层 / 检索层 / 入口与接入层），每条结论要求 `file:line` 证据；关键的高影响结论由我本人再对照源码复核
- 图：[`architecture-2026-12-15.html`](./architecture-2026-12-15.html)
- 标注：`[已核实]` = 本轮亲自对照源码确认；`[审计]` = 子代理审计结果（带 file:line，未逐条复核）；`[未核实]` = 需要运行或读配置才能确认

---

## 0. 一句话结论

架构骨架和设计要求一致：四层金字塔、降级不删除、可恢复、做梦整合、L2 写入双闸查重、失效宽限归档、月度维护，这些都有真实代码支撑。
但源码里有几处会实际削弱效果的缺陷，最要紧的是检索链路上的两个：**查询改写取错捕获组**、**minScore 丢弃全部纯关键词命中**。

---

## 1. 总体结构

```
接入层   OpenClaw hook(SQLite轮询)   Hermes 插件/ov CLI   cron 03:00 + 进程内 CronScheduler
            │                            │                        │
            ▼                            ▼                        ▼
L4 raw_fragments ──做梦──► L2 refined_memory ──超限降级──► L3 archived_memory
   (FragmentStore)          (MemoryStore)              (ArchiveStore)
                                 │ 同步
                                 ▼
                            L1 DREAM_MEMORY.md (MemoryMDStore，热缓存视图)
旁路：fragment_signals(召回) / profiles(画像) / events(事件) / resources / skills
```

- L1 不是独立存储，是 L2 的一个窗口视图（`memory-md.ts`）。
- 检索是四层混合：L2/L3 走向量 + FTS，L1 走进程内 BM25，L4 无条件兜底。
- 做梦是唯一的整合器：碎片 → 摘要/合并/去矛盾/去重/打分/摘要 → L2。

---

## 2. 数据层（`src/data/`）

### 2.1 `lancedb.ts`（808 行）— schema 权威与连接管理

- `LanceDBClient.connect()`（:64）→ `init()`（:77）依次建 8 张表，再统一建 FTS 索引（:92-96）。
- 建表必须带显式 Arrow schema：从 dummy 行推断会把 embedding 建成 `List<Float64>`，之后建不出向量索引（:153-154, :244-245）。
- 缺列迁移一律 `table.addColumns([{name,valueSql}])`，明确禁止「读全量→删表→重建→写回」（:180-188, :227-230, :278-300）。
- `refined_memory` 迁移后重开表对比 `countRows`，行数变少直接抛错（:291-297）。
- `ensureConnected()`（:400-416）：`connectingPromise` 单飞去重，重连后重跑 `init()`。
- 向量索引：`FORCE_REBUILD_VECTOR=1` 才强制重建；行数 <256 跳过（PQ 需要）；`numPartitions = clamp(floor(sqrt(rows)),10,100)`（:460-503）。
- FTS 索引：同样先 `listIndices` 去重，`Index.fts({})`（:510-545）。
- `[审计]` `resources` / `skills` 有 embedding 列，但从未调用 `createVectorIndex` → 向量检索退化为暴力扫描。
- `[审计]` `getResourceTable` / `getSkillTable` 不调用 `ensureConnected`，`close()` 之后会抛错而不是自动重连（:719, :784）。

### 2.2 `fragments.ts`（401 行）— L4

- `getUndreamed`：`is_dreamed=false AND is_failed=false AND is_expired=false AND timestamp > cursor`（:171-176），查询后内存排序（:180）。
- `searchHybrid`：向量取 2L、FTS 取 2L，两侧都是**名次分**，`0.7v + 0.3b`（:287-323）。
- TTL：`getExpiredCandidates(ttlDays=180)`、`deleteExpiredFragments(90)`（:326, :365）。
- `[审计]` `getUndreamed` 先整表拉取再内存 slice（无 SQL LIMIT），数据量大时每批都全表扫描（:177-178）。
- `[审计]` 游标是闭区间 `<=`，分页时上一批最后一条会重复处理（:175）。
- `[审计]` 多个按 id 的写操作直接插值未转义（:200, :212, :221, :241, :339）。
- `[审计]` `addBatch` 不做 1024 截断/补零，也不转 Float32Array，与 `add` 不一致（:130-155）。

### 2.3 `memory-store.ts`（407 行）— L2

- `add()`：脱敏 → `findSemanticDuplicate(0.92)` → `isCoveredBy` 第二闸 → 写表（:106-167）。
- 语义查重：零向量跳过、跳过已失效行、手算 cosine、全表扫描（:69-102）。
- `search()` 默认排除 `invalidAt > 0`，先多取 `max(limit*3, limit+20)` 再过滤截断（:232-241）。
- `markPermanent` / `markInvalid` 只更新标量列；列表查询必须用反引号引用大小写敏感列名（:291-327）。
- `[已核实]` `:183` 写的是 `await table.schema`（少括号）→ `currentSchema.fields` 永远 undefined，后面的 `makeArrowTable` 分支是死代码。
- `[审计]` `parseMemories` 读取不存在的 `agent` 列 → 恒为 `'unknown'`（:384）。
- `[审计]` `addBatch` 完全跳过语义查重，并把 nullable 字段写成 `undefined`（:199-221）。

### 2.4 `archive.ts`（261 行）— L3

- `add` 复用传入 id；`nextReviewAt = now + 180 天`（:53-76）。
- `search`：向量 + FTS，`0.7v + 0.3b`，过滤 >0（:173-218）。
- `[已核实]` `addBatch` 用 `crypto.randomUUID()` 丢弃传入 id，且不写非空列 `nextReviewAt`（:83-93）。
- `[审计]` `parseArchives` 不解析 `nextReviewAt`，全库也没有任何消费它的代码 → 180 天复审机制只写不读。

### 2.5 `memory-md.ts`（422 行）— L1

- 默认 `maxMemories=100`、防抖 5 秒、`get(id)` 自增访问次数（:44-57, :341-365）。
- 三段装填：24h 新记忆按分数 → 旧缓存按访问次数 Top 20 → 全量按分数补满（:95-134）。
- 被挤出的记忆**刻意不再写 L3**（:158-161，注释说明以前造成 500 多条影子归档）。
- `[审计]` 注释里的 Top 30 / Top 50 上限并不存在，只有 `maxMemories` 一个上限（:115, :125, :133）。
- `[审计]` 评分解析正则只匹配整数，浮点分 round-trip 会丢（:252 vs :319）。

### 2.6 `profile.ts`（469 行）— 画像

- 稳定性公式：`0.6·min(1,log2(ev+1)/log2(10)) + 0.4·min(1,ageDays/30)`（:50-57）。
- `upsert`：同 `facet_type+key` 累加证据；只有新 confidence 更高才覆盖 value（:191-240）。
- `[审计]` `init()` 基本是死代码（LanceDBClient 已建表）；且用 `this.db['conn']` 访问私有字段（:140-184）。

### 2.7 其余

- `db-utils.ts`：`escapeString` 只处理单引号；`parseEmbedding/Tags/SourceFragments` 兼容 Arrow Vector / 数组 / JSON 字符串。
- `checkpoint.ts`：`data/.dream_checkpoint` 的读写；`save` 非原子且吞掉错误（:45-51）。
- `memory.ts`：类型定义；`agent/layer/from` 是运行时字段，没有对应列。
- `event-patterns.ts`：共享正则；fact 分支带 `/g`，共享实例有 `lastIndex` 状态问题。

---

## 3. 做梦层（`src/dreaming/` + `cron-dream.ts` + `optimize.ts`）

### 3.1 调度与护栏

| 机制 | 实现 | 证据 |
|---|---|---|
| 进程锁 | `data/.dream_process.lock`，`open('wx')` 创建，僵死锁可接管 | `lock.ts:82-105` |
| 断点续传 | `data/.dream_checkpoint`（最后 timestamp/id、批次、总数） | `checkpoint.ts:22-70` |
| 进程看门狗 | 50 分钟硬超时 `process.exit(2)`，退出钩子解锁 | `cron-dream.ts:170-175` |
| 单轮上限 | 45 分钟早停，保留 checkpoint | `dreamloop.ts:173` |
| 查询失败保护 | 连续 5 次失败提前结束 | `dreamloop.ts:172` |
| 双触发通道 | 外部 cron 03:00 + 进程内 `CronScheduler` | `system.ts:266-285`、`scheduler.ts:113-143` |

`[审计]` `CronScheduler` 的 `timezone` 字段从不参与计算，用的是本地 Date；`getNextRunTime` 只向后搜 24 小时，周/月表达式会算错。

### 3.2 批循环

每批 `DREAM_BATCH_SIZE=50`，批间 `DREAM_BATCH_INTERVAL_SEC=30`：

1. 取未做梦碎片（带游标）。
2. prompt 长度保护：估算 >50000 字符时每条截到 ≤800 字（`dreamloop.ts:206-219`）。
3. `consolidate(fragments, memories)`。
4. 零产出守卫：0 条 → 整批 `is_failed`，不推进游标（`dreamloop.ts:251-263`）。
5. prune：`adjustedScore = score + signalBoost`，≥5 保留，再按 200 行裁剪（`pruner.ts:64-141`）。
6. supersede：找 cosine ≥0.85 的旧记忆，LLM 判定，单轮最多标 5 条失效（`consolidate.ts:469-544`）。
7. L2 内容查重（归一化精确 + 子串近似）。
8. 写 L2：`memoryStore.add`。
9. `markDreamed(本批 id ∪ sourceFragments)` → 保存 checkpoint。
10. 批内异常：打印「下次重试」，但仍推进游标并存 checkpoint（`dreamloop.ts:382-401`）。

### 3.3 Consolidate 六步

| # | 步骤 | LLM 输出 | 失败行为 | 证据 |
|---|---|---|---|---|
| 1 | summarize | `{"entries":[{content,tags}]}` | 0 条时最多再试 2 次；embedding null 直接抛错中止本轮 | `consolidate.ts:163-232` |
| 2 | merge | 同 entries | 解析失败 = 输入原样保留 | `consolidate.ts:238-360` |
| 3 | contradiction | `{contradictions,removed,retained}` | 解析失败原样返回；无删除上限；`retained` 被忽略 | `consolidate.ts:392-461` |
| 4 | dedup | 无 LLM | 纯内存，cosine >0.85 丢弃后出现者 | `consolidate.ts:127-157` |
| 5 | score | `{"scores":{"[0]":7}}` | 缺失默认 5，clamp 0–10 | `consolidate.ts:549-571` |
| 6 | abstract | `{"summaries":[{abstract,overview}]}` | 失败不重试 | `consolidate.ts:803-842` |

底层 `OpenClawLLM.completeWith`：主模型最多 6 次尝试，429/529/5xx/网络错误可重试，指数退避；全局超时 120 秒；仍失败且有兜底模型时再调一次（`llm.ts:150-204`）。

### 3.4 批后治理

- **Step 2.8 L2 容量治理**（`dreamloop.ts:425-479`）：超过 2000 条时挑「非永久 + 分数 ≤5 + ≥30 天 + 90 天未召回」的候选（最多 200），再做 0.92 近重复分组，**只降级近重复的多余说法，代表留在 L2**。→ 上限是软的：候选彼此不相似时一条都不降。`[已核实]`
- **Step 2.85 失效归档**（`dreamloop.ts:481-513`）：`invalidAt` 满 7 天宽限 → 写 L3 → 删 L2；永久记忆豁免。
- **Step 3 事件提取**（`dreamloop.ts:515-526`）：对**全部**已做梦碎片重跑正则抽取，写入 events（按内容 hash 去重）。
- **Step 3b 事件→画像**（`dreamloop.ts:527-547`）：fact/decision/preference 全量 upsert 进 profiles。
- **Step 4 TTL 扫描**（`dreamloop.ts:554-587`）：180 天以上、未被 L2 引用、零召回的碎片标过期。
- **Step 5 物理删除**（`dreamloop.ts:589-599`）：再过 90 天删除。`[已核实]` 它嵌在 `if (expiredCandidates.length > 0)` 里 → 某轮没有新候选时，早已过期的碎片不会被删。
- **收尾**：`checkpointStore.clear()`、读 L1 行数、返回 DreamResult（`pruned/deleted` 恒为 0）。
- **月度 optimize**（`cron-dream.ts:194-221`）：≥28 天对 8 张表 `optimize`，全部成功才更新 marker。

### 3.5 死代码

- `SkillExtractor` 未接入 DreamLoop / MemorySystem（skills 表实际为空）；`dryRun` 仍会写盘（`skill-extractor.ts:141, :162-189`）。

---

## 4. 检索层（`src/retrieval/` + `embedding/`）

### 4.1 主流程（`hybrid.ts:90-123`）

1. 合并默认选项：`vectorWeight 0.7 / keywordWeight 0.3 / limit 10 / minScore 0.5`（:40-50）。
2. 规则改写 query（`query-rewriter.ts`）。
3. `embed(改写后的 query)`（:100）。
4. L2：向量 2L（名次分 `1-i/n`）+ FTS 2L（sigmoid 归一）。
5. L3：`archiveStore.search`（向量 + FTS）。
6. 融合：`0.7·vectorScore + 0.3·bm25Score`，过滤 `>= minScore`，截断 2L（:315-325）。
7. L1：`searchLayer1` 读 DREAM_MEMORY.md（md5 + 5 秒 TTL 缓存），段落解析，BM25（:378-422）。
8. L4：无条件 `searchLayer4Fallback`（:105-113），命中关键词再加分（:542-558）。
9. `mergeWithFallback` → MMR 重排（λ 硬编码 0.5）→ 取 L（:563-616）。

生产路径 `MemorySystem.retrieve` 再叠加一层：用**原始** query 重新 embed → 取召回信号 → `MMRReranker.rerank(λ=0.8, recency 0.3, 半衰期 14 天)`（`system.ts:379-460`、`rerank.ts:93-167`）。

### 4.2 BM25（`bm25.ts`）

- 中文按 CJK 连续段切 bigram，ASCII 词长 ≥2 才保留（:38-74）。
- `k1=1.5`、`b=0.75`、`minTermLength=2`（:21-30）；单汉字查询分词为空 → 直接返回 []。
- IDF 缓存在 dirty 时全量重建；平均文档长度在每个候选上现算，约 O(D²·Q)。

### 4.3 Embedding（`embedding/index.ts`）

- `bge-m3-mlx-4bit`，`http://localhost:28789/v1`，1024 维（:14-18）。
- LRU 上限 10000；`embedBatch` 失败重试一次，仍失败返回 `null`，绝不写零向量（:75-108）。
- `[审计]` `healthCheck` 请求 `/api/tags`（实测 404）→ 永远 false（:138-145）。

### 4.4 检索层问题

- `[已核实]` `query-rewriter.ts:25` 的正则第 1 组是「那个|这个|什么的」，`:88-89` 却把 `match[1]` 当作改写结果 → 查询被毁成「那个」。
- `[已核实]` `minScore=0.5` 会丢弃所有纯 FTS 命中（BM25 最多贡献 0.3），L4 却不受阈值约束。
- `[审计]` hybrid 内的 MMR 丢弃融合分，只用 cosine 重排。
- `[审计]` L4 的 embedding 被替换成 query 向量，diversity 恒为 0，且 combinedScore 可压过 L2/L3。
- `[已核实]` L1 条目 embedding 全零（`hybrid.ts:412`），rerank 的 cosine 无零范数保护（`rerank.ts:28-42`）→ NaN。
- `[审计]` L2 的 FTS 行未经过 `parseMemories`；L3 的纯关键词命中永不召回。
- `[审计]` 每次检索 embed 两次；开启 trace 时每次多一次 LLM 意图分析，且带 target_type 会把 L1/L3/L4 全关掉。

---

## 5. 入口与接入层

### 5.1 `MemorySystem`（`system.ts`）

公共方法：`init / isInitialized / saveFragment / retrieve / runDream / dream / redreamAll / getMemoryMarkdown / getStats / shouldDream / getAllMemories / getAllArchives / syncBM25Index / getConfig / getStatus / getDreamLoop / close / getProfileFacets / getProfileContext / setProfileFacetState / rebuildProfileFromMemories / pruneLowStability / getEvents / searchEvents / getEventSummary / extractEventsFromFragments`。

- `init()`：`db.connect` → `db.init` → `profileStore.init` → `eventStore.init` → `memories.syncToLayer1()`（:292-317）。
- `saveFragment`：截断 2000 → embed → 写 L4（:336-368）。
- `retrieve`：混合检索 → 两级 MMR → 记信号 → L3 恢复 / L4 晋级 → 返回 `{content, agent, abstract?, overview?}`（:379-460）。
- `[审计]` `refreshDreamingConfig` 是死代码；`getStats().memoryLines` 是 `memoryCount*3` 估算。

### 5.2 OpenClaw hook（`handler.js`）

- 轮询 `openclaw-agent.sqlite` 的 `transcript_events`（5 秒），解压 zstd，过滤 user/assistant，清洗噪音。
- 写碎片：`id='ex_'+sha256(...)`，双重去重，embedding 失败重试三次后填零向量，写 L4。
- `[已核实]` `:374` 调用 `ms.generateSessionSummary`，但 `src/` 里 0 命中 → TypeError 被 catch 吞掉。
- `[审计]` 会话摘要逻辑永不执行（刚写完就检查「距上次写入 ≥1 小时」）；hook 进程里的 MemorySystem 从不 close（定时器与连接泄漏）。

### 5.3 Hermes 插件（`~/.hermes/plugins/daqiang/__init__.py`）

- `prefetch` 只读 L1（按 mtime 缓存）；`memory_search/add/stats` 走 `ov` CLI；`sync_turn` 入队后串行 `ov add`。
- 写入直接落 L2，跳过 L4 → LLM 摘要 → L2 的设计链路；且 `ov add` 不刷新 L1，prefetch 要等下一次 init 或做梦才看得到。

### 5.4 `bin/ov.js`

`add / search / pin / unpin / pinned / invalidate / validate / invalidated / delete / stats / help`。
每条命令都完整构造并 init 一个 MemorySystem（每次重写 L1），`finally` 里 close。
`[审计]` `--trace` 只是 TODO；未知子命令静默 exit 0；直接访问 private 字段。

---

## 6. 配置来源与默认值

| 来源 | 内容 |
|---|---|
| `~/Project/memory-system/.env` | `LLM_MODEL=agnes-3.0-flash`、`LLM_BASE_URL=https://apihub.agnes-ai.cn/v1`、fallback 配置、`DREAM_BATCH_SIZE=50`、`DREAM_BATCH_INTERVAL_SEC=3`、`LLM_TIMEOUT_SEC=300` |
| `memory-config.json`（项目根，其次 `~/.openclaw/`） | 只覆盖 `retrieval.mmrLambda=0.8` |
| 代码默认（`config/index.ts`） | embedding bge-m3 @ :28789 / 1024；retrieval topK 10 / 0.7 / 0.3 / mmrLambda 0.5 / useBM25 true；dreaming maxMemoryLines 200 / ttlDays 180 / scheduledHour 3 |
| 环境变量 | `DREAM_L2_MAX_COUNT=2000`、`DREAM_L2_DEMOTE_BATCH=200`、`DREAM_INVALID_GRACE_DAYS=7`、`DREAM_MAX_DURATION_MIN=45`、`DREAM_MAX_RUNTIME_MIN=50`、`FORCE_REBUILD_VECTOR/FTS` 等 |

---

## 7. 问题清单（按严重度）

### P0 · 影响正确性

| # | 问题 | 证据 | 状态 |
|---|---|---|---|
| 1 | 查询改写取错捕获组，查询被毁成「那个/这个」 | `query-rewriter.ts:25,88-89` | 已核实 |
| 2 | `minScore=0.5` 丢弃全部纯 FTS 命中 | `hybrid.ts:44,323` | 已核实 |
| 3 | L2 容量是软上限（只降近重复成员，代表不降） | `dreamloop.ts:444-465` | 已核实 |
| 4 | 过期碎片物理删除嵌在「本轮有新候选」内 | `dreamloop.ts:557-599` | 已核实 |
| 5 | L1 零向量 + rerank 无零范数保护 → NaN | `hybrid.ts:412`、`rerank.ts:28-42` | 已核实 |
| 6 | `archive.addBatch` 丢 id、不写非空列 `nextReviewAt`；该列无人消费 | `archive.ts:83-93` | 已核实 |
| 7 | hook 调用不存在的 `generateSessionSummary` | `handler.js:374` | 已核实 |
| 8 | `await table.schema` 少括号 → 分支死代码 | `memory-store.ts:183` | 已核实 |
| 9 | 零产出守卫整批标 failed，需人工恢复 | `dreamloop.ts:251-263` | 审计 |
| 10 | 批失败仍推进 cursor 并存 checkpoint，早停时可能跳过碎片 | `dreamloop.ts:382-401` | 审计 |
| 11 | 事件来源归属错误（每个事件都写整批前 5 个碎片 id） | `event-extractor.ts:116` | 审计 |
| 12 | TTL 豁免只看 L2，L3 记忆不再保护来源碎片 | `dreamloop.ts:561-576` | 审计 |
| 13 | 先标失效再内容查重 → 新旧可能都丢 | `dreamloop.ts:300-331` | 审计 |
| 14 | 归档 + 删除非原子 → L3 可能出现同 id 重复 | `dreamloop.ts:446-465` | 审计 |
| 15 | merge 匹配阈值仅 0.25，不同主题可能被错配 | `consolidate.ts:288` | 审计 |

### P1 · 检索质量与健壮性

- hybrid 内 MMR λ 硬编码 0.5，丢融合分（`hybrid.ts:603`）
- L4 boost 可抢占前排（`hybrid.ts:552,584-590`）
- L2 FTS 行未 parse（`hybrid.ts:347-357`）
- L3 纯 FTS 命中永不召回（`archive.ts:194-204`）
- 每次检索 embed 两次（`hybrid.ts:100`、`system.ts:402`）
- trace 模式下每次检索一次 LLM 意图分析且缩小检索面（`traceable-retrieval.ts:55-74`）
- embedding 失败让整个检索抛错（`hybrid.ts:100`）
- `healthCheck` 恒 false（`embedding/index.ts:140`）
- 共享 `/g` 正则 `lastIndex` 残留（`safety.ts:54-56`）
- BM25 约 O(D²·Q)（`bm25.ts:236`）

### P2 · 死代码 / 注释与实现不符

- SkillExtractor 未接入（`skill-extractor.ts`）
- LLM 版 QueryRewriter 无引用（`query-rewrite.ts`）
- `refreshDreamingConfig`、`parseScore`、`ProfileStore.init` 的 try 分支
- resources / skills 无向量索引
- `ov search --trace` 是 TODO
- HOOK.md / README 已过时
- L1 上限 100 与 L2 maxMemoryLines 200 口径不一致

### 已符合要求的核心机制

四层 + 非破坏性降级、L3 命中自动恢复、双闸查重（0.92 + 内容覆盖）、失效 7 天宽限、近重复分组降级、缺列只加列不重建、进程锁 + 断点续传 + 双看门狗、月度 optimize、LLM 重试/退避/兜底。

---

## 8. 建议的修复顺序

1. `query-rewriter.ts` 捕获组（一行改动，收益最大）。
2. `minScore`：纯 FTS 命中的评分口径（把 BM25 归一到 0–1 与向量同量纲，或对纯关键词命中放宽阈值）。
3. L1 零向量：给 rerank 的 cosine 加零范数保护，或 L1 条目直接跳过向量重排。
4. TTL 物理删除移出 `if (expiredCandidates.length > 0)`。
5. 容量治理：明确「软上限」是否符合预期；若不是，让代表也参与降级。
6. `archive.addBatch` 补 `nextReviewAt` 并尊重传入 id；决定 180 天复审是接上还是删掉。
7. hook 的 `generateSessionSummary` 与 MemorySystem 泄漏。
8. `memory-store.ts:183` 括号。

每一步都应先提交 git 建还原点，再跑 `npx tsc --noEmit` + `npx jest` + `npm run build`。

---

## 9. 本次未核实项

- ~~LanceDB 默认 FTS 分词器对中文的实际切词效果（未配置 ngram/jieba）。~~ 已实测：不切中文，整段中文成一个 token，「网关」82 行只能召回 0 条；JS 绑定只暴露 `withPositions`，无分词器配置。L2 已改进程内 bigram BM25（`f2a3074`）。
- ~~`_score` 是否为 BM25 原始分，sigmoid 的 `/5` 没有标定依据。~~ 实测 2.2–7.3，无标定依据；L2 已不再使用 `_score`（sigmoid 归一随 `ftsSearchLayer2` 一起删除）。L3/L4 仍用原生 FTS 分数。
- `.env` / `.env.dream` 的完整取值（只读到子代理汇总的内容）。
- 线上 L2/L3/L4 行数为近期实测值，非本轮重新统计。

---

## 10. 修复记录（本轮之后）

验证门槛：每次提交前 `npx tsc --noEmit` + `npx jest` + `npm run build`。测试基线 19 suites / 72 tests → 46 suites / 427 tests；真实覆盖率（`collectCoverageFrom` 全量 `src/**/*.ts`）语句 86.8% / 分支 75.8% / 函数 84.0% / 行 88.5%。

| 提交 | 内容 |
|---|---|
| `49d08a7` | 审计前还原点 |
| `b7d6099` | 第一批 P0 |
| `69b0c28` | 剩余 P0（零产出不 park、失败批不跳碎片、事件来源归属、TTL 覆盖 L3、失效后再查重、L3 幂等、merge 阈值 0.5） |
| `8ea6c1e` | P1 检索链路（embedding 失败降级、一次检索只 embed 一次、L4 不替换 embedding、MMR 用融合分且 λ 可配、L3 纯 FTS 补入、trace 默认不跑 LLM、healthCheck、`/g` 正则、BM25 均长） |
| `cfe45c4` | P2（删 `query-rewrite.ts`、`ProfileStore.init` 只对表不存在建表、`ov --trace` 实现、资源/技能表向量索引、注释口径、重写 HOOK.md） |
| `e4f1f15` | `enableTrace` 默认值真正生效（`retrieve()` 内还硬编码 true；同一查询 2721ms → 187ms） |
| `dd9b415` | 审计正文剩余实质问题（cron 周/月表达式、`addBatch` embedding 与字段、L1 小数评分、resource/skill 表 `ensureConnected`） |
| `6e2a21f` | 180 天复审接上：`reviewDueArchives` 只报告 + 续期，**从不删除** |
| `f2a3074` | L2 关键词检索改用进程内中文 bigram BM25（原生 FTS 中文召回实测 0–6%，改后 78–100%；1972 行索引构建 52ms） |
| `9845739` | 本报告补修复记录 |
| `b24d608` | `getUndreamed` 两段式（先投影 id/timestamp，不再整表拉 embedding；35ms → 20ms）、游标 `>=` 不漏同毫秒碎片（dreamloop 用 attemptedIds 防重）、按 id 操作统一转义 |
| `8c77a03` | `checkpoint.save` 原子写（tmp + rename）、`parseMemories` 不再读不存在的 `agent` 列 |
| `9d6340d` | 失败碎片改为带冷却的重试（1/2/4/8 天，第 5 次永久作废），不再一次失败永久跳过 |
| `50dad1b` | 做梦主管线与检索主路径端到端测试；路 B 跳过冷却中碎片 |
| `9521505` | `MemorySystem` 门面 23 例（`system.ts` 0% → 74.5%） |
| `826eff0` | scheduler / optimize / rerank / archive / hybrid 内部逻辑测试 |
| `c4ec758` | 测试补齐到 40 套件 / 345 用例，真实覆盖率 73.4%；jest 门槛上调至 72/63/69/74 |
| `f37ec9d` | event-extractor / resource-store / skill-store 测试；固定三个已知 bug（camelCase 列名小写化、SkillStore.add Int64、tags/triggers 读回为空） |
| `174f55b` | dreamloop / fragments / lancedb 分支测试；46 套件 / 427 用例，真实覆盖率 86.8%，门槛上调至 85/74/82/87 |
| `9720d87` | 本报告：覆盖率 86.8%、记录测试实测出的缺陷 |
| 本轮修复 | 测试实测出的缺陷全部修掉（见下表「本轮修掉的缺陷」），测试同步改为断言正确行为；`tsc` + 46 套件 / 427 用例 + `build` 全绿 |
| hook `dab0739` | 会话摘要用上一轮活动时间判定、不 close 全局单例、未实现时只提示一次；HOOK.md 提交 |

已修的 P0：#1–#15。已修的 P1：全部 10 条。

**本轮修掉的缺陷**（先由测试固定、再修源码；每处都改成断言正确行为）：

| 缺陷 | 根因 | 修法 |
|---|---|---|
| `ResourceStore.getByType` 报 `No field named resourcetype` | where 里 camelCase 列名未加引号，DataFusion 小写化 | 列名加反引号（这个方言里双引号是字符串字面量，只有反引号是标识符） |
| `SkillStore.incrementUsage` 报错 | `valuesSql` 表达式里的 `usageCount` 未加引号 | 表达式写成 `` `usageCount` + 1 `` |
| `FragmentStore.getBySessionId` 报 `No field named sessionid` | 同上，未加引号 | 加反引号 |
| `FragmentSignalStore` 统计恒为默认值 | 三处 where 未加引号 + 异常被空 catch 吞掉 | 加反引号；catch 改为 `console.warn`；`retrievedAt`（Int64 → BigInt）统一 `Number()` |
| `SkillStore.add` 在新库报 Int64 列错误 | 单条写入缺 `usageCount`/`lastUsedAt` 等 Int64 列 | `add` 统一走 `addBatch`，两条路径行结构一致 |
| `tags` / `triggers` 读回为空 | LanceDB 返回 Arrow Vector，本地 `parseTags` 只认数组/JSON 字符串 | 改用 `db-utils.parseTags`（支持 `toArray()`） |
| `profile.upsert` 含单引号的 key/value 查不回 | 写库转义一次、查询再转义一次 | 库里存原文，只在拼查询时转义（**注意**：旧库里已存的转义文本不会自动迁移，含单引号的历史行仍查不回） |
| `memory-md` 正文尾部多一条 `---` | 解析时把记忆间的分隔线收进正文 | 保存正文前剥掉尾部分隔线 |
| `parseMemoryEntries` 遇 `null` 条目抛 TypeError | 直接访问 `e.sourceIds` | 跳过非对象条目，其余照常解析 |
| `dreamloop` 的 `pruned`/`deleted` 恒为 0 | `totalDeleted` 从未累加；`pruned` 错用了 `totalDeleted` | 物理删除数累加进 `totalDeleted`；`pruned` 按「新记忆候选 - pruner 留下的」累加 |
| 新建 `archived_memory` 表向量检索不可用 | `createTable(dummyData)` 靠推断，embedding 成了 `List<Float64>`（声明的 schema 是死代码） | 改用 `makeArrowTable(dummyData, { schema })` 建表（`createEmptyTable` 在 apache-arrow 上会崩）；临时库实测 `store.search` 正常 |

**澄清**：「零产出 checkpoint 被收尾清掉」经复核**不是 bug**——正常跑完后清 checkpoint 是设计意图，下一轮从 0 重扫才能重试那些没标记做梦的碎片（测试「零产出后下一轮仍能重试成功」正是依赖这个行为）。

**仍存在的限制**（不是 bug）：

- SkillExtractor 已被彻底删除（大哥确认不要这个功能）；skills 表与 SkillStore 还在（检索的 target_type=skill 仍用它）。
- L3 / L4 仍用 LanceDB 原生 FTS → 中文召回同样差（L3 目前为空，L4 只是兜底）。有数据再说。
- hook 里的会话摘要逻辑已删除（`MemorySystem` 没有 `generateSessionSummary`，大哥确认不做）。
- hook 进程里的 MemorySystem 单例从不 close（刻意如此，见 `f6a6b0a`）。

