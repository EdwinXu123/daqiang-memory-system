---
name: memory-system-architecture
category: mlops
description: 大强记忆系统架构与 L4 直查；碎片入库验证、断流判断、查谁刚记了啥用它。
---

# 大强记忆系统架构

## Overview

**项目位置**: `~/Project/memory-system/`
**技术栈**: TypeScript, LanceDB (@lancedb/lancedb), Apache Arrow
**架构**: 4层语义金字塔 + BM25 + 向量检索 + Dream Loop 定时整合

## 分层架构

| Layer | 名称 | 存储 | 用途 |
|-------|------|------|------|
| L1 | DREAM_MEMORY.md | 文件缓存 | 热检索摘要（BM25） |
| L2 | refined_memory.lance | LanceDB | 精炼记忆（向量搜索） |
| L3 | archived_memory.lance | LanceDB | 降级/旧记忆 |
| L4 | raw_fragments.lance | LanceDB | 原始对话碎片 |

**各层条数量级（被问「用了这么久怎么才 1800 多条」时照这个答）**：L2 有 `DREAM_L2_MAX_COUNT`（默认 2000）上限，超了每轮最多降 200 条到 L3，所以 L2 长期稳定在 1800–2000；历史量在 L4 碎片（万级）、L3 归档和 session_summaries。先用 `for (const n of await conn.tableNames())` 逐表 `countRows()` 拿实数，再说「没丢，只是分层了」——不要把 L2 的条数当成全部记忆。

L1 是 L2 的 100 条精选快照、L3 曾堆满 L1 挤出副本（已无声并停掉该逻辑，详见 `references/layer-lifecycle-and-capacity.md`）—— 被问「上限是不是太小/是不是丢记忆」时先读它。

**L2 上限是硬上限（2026-12-15 修）**：容量治理先做近重复分组，只降级「多余的说法」；合并后若仍超限，会继续按「低分 → 最老」降级代表，直到压回 `DREAM_L2_MAX_COUNT` 以内或达到单批上限。别再把「代表留在 L2」当成可以永久超限的理由。

## 核心模块

### 数据层
- **FragmentStore** (`src/data/fragments.ts`) — L4 碎片，TTL过期支持，`is_expired` 字段
- **MemoryStore** (`src/data/memory-store.ts`) — L2 精炼记忆，同步到 L1
- **ArchiveStore** (`src/data/archive.ts`) — L3 降级记忆
- **ProfileStore** (`src/data/profile.ts`) — 用户画像 facets，stability/evidence 追踪
- **EventStore** (`src/data/event-store.ts`) — 事件持久化（fact/decision/commitment等）

### 处理层
- **DreamLoop** (`src/dreaming/dreamloop.ts`) — 每日凌晨3点 cron，处理未做梦碎片
- **Consolidate** (`src/dreaming/consolidate.ts`) — 碎片合并为记忆
- **QueryRewriter** (`src/retrieval/query-rewriter.ts`) — 自然语言 → 关键词
- **SafetyModule** (`src/utils/safety.ts`) — 密钥检测和脱敏
- **EventExtractor** (`src/dreaming/event-extractor.ts`) — 启发式事件提取

### 入口
- **MemorySystem** (`src/system.ts`) — Facade，初始化所有 store，暴露公开 API
- **LanceDBClient** (`src/data/lancedb.ts`) — DB连接，表创建

## 添加新模块检查清单

1. 在 `src/data/` 或 `src/dreaming/` 创建模块文件
2. 在 `lancedb.ts` 中创建表：**一律显式 Arrow schema**（`makeArrowTable([dummy], { schema: buildXxxSchema() })`），dummy 行必须带齐 schema 里每一个字段（少一个 Int64 字段就报 `Need at least 8 bytes in buffers[0]`）
3. 在 `LanceDBClient.init()` 中调用 `initXxxTable()`
4. 在 `MemorySystem` 类中添加属性 + 构造函数初始化
5. 在 `MemorySystem.init()` 中调用 `.init()`
6. 在 `MemorySystem` 中暴露公开 API 方法

## 关键模式

### LanceDB 表创建（JS API - 兼容方案）
```typescript
// 方案 A: 空表初始化（LanceDB 自动推断 schema）
const table = await conn.createTable('refined_memory', [{
  id: 'init',
  content: ' ',
  embedding: new Array(1024).fill(0),
  score: 0,
  tags: ['x'],              // 必须有元素
  createdAt: BigInt(0),     // 或普通数字 0
  updatedAt: BigInt(0),
  sourceFragments: ['x'],   // 必须有元素
  type: '',                 // nullable 用空字符串
  abstract: '',
  overview: ''
}]);
await table.delete("id = 'init'");

// 方案 B: 添加数据时使用表 schema（仅当表非空时）
const { makeArrowTable } = require('@lancedb/lancedb');
const currentSchema = await table.schema();  // 获取表 schema（是方法，漏括号会永远拿到 undefined）
const arrowRow = makeArrowTable([memory], { schema: currentSchema });
await table.add(arrowRow);

// 方案 C: 要向量索引的表（refined_memory 等）必须显式 schema 建表
// 靠 dummy 行推断时 embedding 会变成 List<Float64>（普通数组）或 Struct（Float32Array），
// 两种都建不出向量索引：no indices supported for the field `embedding`
const arrow = makeArrowTable([dummyRow], { schema: this.buildMemorySchema() });
await conn.createTable('refined_memory', arrow);
await table.delete("id = '00000000-0000-0000-0000-000000000000'");
```

**⚠️ LanceDB Schema 兼容性陷阱（2026-08-24 发现并修复）**：

`makeArrowTable()` 不带 schema 参数时才从数据推断类型（带 schema 时按 schema 生成，方案 C 实测可用）。创建包含 nullable 字段的表时：

1. **dummyData 必须包含所有字段**（包括 nullable 字段，用空字符串占位）
2. **空数组会导致类型推断失败**（tags、sourceFragments 至少需要一个元素）
3. **加字段用 `table.addColumns([{ name, valueSql }])`**（0.10.0 实测可用，可引用已有列）；**绝不要**「读全量 → 删表 → 重建 → 写回」，写回一失败整表就空了
4. **创建 events 表时不要传 schema**：直接用数据创建，LanceDB 会自动推断

见 `references/lancedb-schema-troubleshooting.md` 和 `references/lancedb-schema-fix-2026-08-24.md` 获取完整解决方案。

### ⚠️ LanceDB 版本要求（2026-08-24 确认）

**问题根因**：`@lancedb/lancedb@0.27.x` + `apache-arrow@13.x` + Node.js v22 存在根本性兼容问题。

**解决方案**：
```bash
# 使用以下版本组合（已通过验证）
npm install @lancedb/lancedb@0.18.0 apache-arrow@17.0.0 --legacy-peer-deps
```

**实际使用版本**（2026-10-24 实测 `node_modules` + `package-lock`，之前记的 0.18/17.0 已过时）：
- `@lancedb/lancedb`: **0.10.0**
- `apache-arrow`: **12.0.0**
- Node.js: v22.23.1

`table.optimize()` / `table.listIndices()` 在 0.10.0 上都可用（已实测）。

**关键规则**：
1. **加字段用 `table.addColumns()`**（Lance 的 ADD COLUMN，实测 1877 行 134ms、行数与 embedding 类型不变）— 重建表的路子实测会丢数据，见 `references/lancedb-schema-troubleshooting.md`
2. **nullable 字段必须用空字符串占位** — 不能用 null（会导致 Arrow 推断失败）
3. **Array 字段不能为空** — 至少需要一个元素（如 `['x']`）
4. **空表初始化技巧**：先添加一行 dummy 数据，删除后再正常添加
5. **创建 events 表时避免传递 schema**：直接用数据创建即可

### ⚠️ update() 不支持数组字段（2026-10-24 踩坑）

`table.update({ where, values })` 的 `values` 只接受**字面量**（string / number / bool）。想顺手把 `embedding`（FixedSizeList(1024)）一起更新会直接报错：

```
lance error: Invalid user input: LanceError(IO): Only arrays of literals are supported in lance.
```

**所以改 content 只能改 content**，向量保持旧值。要更新向量必须 delete + add（会换 id，`sourceFragments` 引用会断），或者整表重建。清洗 JSON 壳时因为旧向量本就基于含正文的 JSON 算出来、语义接近，只改 content 是可接受的（FTS 索引建在 content 上，分词立刻变干净，这才是主要收益）。

### 检索层的坑（2026-12-15 修复并补齐）

- **BM25 中文必须二元组分词**：中文单字 token 会被 `minTermLength`（默认 2）全部过滤 → 中文文档索引为空、中文查询恒返回空结果。按连续中文串切 bigram（`记忆系统` → 记忆/忆系/系统），英文统一小写。改分词必须配单测，并且先把修复 stash 掉确认测试会失败。
- **LanceDB 原生 FTS 不切中文，别拿它当中文关键词检索**：默认分词器把整段中文当一个 token，实测「网关」库里有 82 行、FTS 召回 0 条，多数词召回率 0–6%（对比基准是 `content LIKE '%词%'` 的行数，这是唯一可靠的中文召回真值）。JS 绑定 `FtsOptions` 只暴露 `withPositions`，没有分词器/ngram 配置项，改不了。L2 已改用进程内 bigram BM25：只索引 `id+content`（不要连 1024 维 embedding 一起拉进内存），缓存 60 秒，命中后按 id 回表取整行；1972 行建索引 52ms、查询 <1ms，召回 78–100%。L3/L4 仍是原生 FTS。写 L2 的路径（做梦、L3 恢复、L4 晋级）要调 `retrieval.invalidateLayer2Index()` 立即失效索引，别干等 60 秒 TTL；跨进程写入（cron 做梦子进程）仍只能靠 TTL 兜住。
- **FTS 分数不要用 `sigmoid(_score/5)` 归一**：`_score` 实测 2.2–7.3，`/5` 没有任何标定依据，sigmoid 会把所有命中压到 0.6–0.8 的窄带里，区分度几乎为零。自行检索时按本次最高分归一（`score / maxScore`）保留相对大小。
- **target_type 只能过滤 L2**：L1（MEMORY.md 段落）、L3（归档）、L4（碎片）都没有 `type` 字段。按类型检索时这几层必须跳过，否则错类型的结果会混进“只要 skill/resource”的结果里。
- **口语改写别取捕获组当结果**：`query-rewriter.ts` 的口语正则里有的第 1 组是指代词本身（那个|这个|说过），按 `match[1]` 取会把「查一下那个 OpenClaw 配置」改写成「那个」，而这个串同时用于 embedding 和 FTS，等于毁掉整次检索。规则一律写成「命中即替换」，并在结果为空时退回原查询。同义词扩写只加在关键词侧，别拼进查询串（`服务|service|daemon` 会被拿去算 embedding）；删口语词后要收拾残句（别留下孤零零的「我」）。
- **minScore 不能拿向量口径去卡纯关键词命中**：向量分是名次分（0–1），BM25 只占 0.3 权重，纯 FTS 命中的 combinedScore 最多 0.3，`minScore=0.5` 会把它们全丢；而 L4 兜底又完全不经过阈值。放行纯 FTS 命中，由 FTS 自身排序和最终 MMR 收口。
- **零向量必须做零范数保护**：L1 条目 embedding 是全零，cosine 除零得 NaN，而 NaN 比较恒为 false，会让 MMR 退化成「按原顺序取」。cosine 里 `if (normA === 0 || normB === 0) return 0;`，无可用向量的条目改用自身评分参与排序。
- **全零向量 = 降级模式，不是「差一点的结果」**：LanceDB 对零向量不报错，会按「到原点的距离」返回一批看似正常、实际毫无相关性的行。embedding 失败时要用 `queryEmbedding.some(v => v !== 0)` 判定并**跳过**向量检索（L2/L3/L4 都跳），只走 FTS/关键词路径；别把零向量继续喂给 `vectorSearch`。
- **embedding 失败不许让整次检索抛错**：检索是读路径，服务抖动时应该降级成纯关键词检索并 `console.warn`，而不是把异常抛给调用方。写入路径才该失败即停。
- **FTS 原生行是 Arrow 结构，必须 parse 再用**：`table.search(q,'fts',['content'])` 返回的 `embedding` 是 FixedSizeList、`tags`/`sourceFragments` 是 List。直接展开会让下游 cosine 拿到非数组、标签匹配永远为空——且**不报错**。统一走 `parseEmbedding/parseTags/parseSourceFragments`。
- **空表做 FTS 会抛 `Cannot read empty range 0..0`**：Lance 对零行表建全文索引扫描直接报错，代码 catch 住只打 warn，L3 这一路就静默失效。`ArchiveStore.search()` 开头先 `countRows()` 短路返回空数组。写这类短路要防手写假表：测试里的 fake table 可能没有 `countRows`，用 `typeof table.countRows === "function"` 判断后再调，别直接调用（会让三个既有测试全挂）。
- **L3 归档投回 L4 再做梦，别指望能把 L3 清空**：把归档条目当未做梦碎片注入 L4 重跑，212 条两轮后只有 133 条被新 L2 引用（63%，第一轮 94，第二轮只多 39，收益递减），短事实（「越南出差」）两轮都没收进去。判断「是否已进 L2」只用 `sourceFragments` 引用（硬证据）；不要用字符/词重叠判定——L2 是提炼，措辞必然不同，既会漏判（`hermes v0.22.5` 其实在 L2 里）也会误判。
- **清空 L3 的安全前提是「内容已在 L4」，不是「已被 L2 引用」**：注入后逐条核对每个 id 仍在 L4 且未过期（实测 212/212 在、0 过期），满足即可清空——没进 L2 的靠 L4 兜底，最坏多查一层。只清到一半就停（留着归档）也可以，但别把「必须被 L2 引用」当成清白名单。核对一定逐条做，不要拿一条代表整簇：同一批里既有垃圾（`normal`）也有真事实（越南出差）。
- **`markDreamed` 不检查覆盖率，是漏信息的结构性原因**：碎片处理完就被标成已做梦，不管它有没有真的进了某条记忆，漏掉也不会自动重试；提示词只能「要求」覆盖，要根治得在标记前校验 sourceIds 引用（未覆盖的重试或留待下一轮）。
- **纯 FTS 命中要补进结果集，不能只补分数**：先按向量结果建 id 集合、再遍历 FTS 行时，只给已存在的行赋值 `bm25Score` 会丢掉「向量没搜到、关键词精确命中」的条目（L3 因此长期召回不到）。未命中的 FTS 行要 parse 后以 `vectorScore: 0` 追加。
- **MMR 只调分数，别改 embedding**：为了让 L4 排前面而把 embedding 换成查询向量，会让所有被替换的条目彼此相似度恒为 1，多样性项直接失效、低分条目也被顶到前排。要加权就调 `score`（并封顶），保持 embedding 原样。
- **MMR 的相关性优先用融合分**：`combinedScore` 已经含向量名次分和 BM25 加权，比单独 cosine 更接近真实相关性；没有融合分才退回 cosine，无向量的条目再退回 `score/10`。λ 不要硬编码，读 `config.retrieval.mmrLambda`。
- **默认不要在检索里调 LLM**：意图分析（拆 typedQueries）每查一次就是一次 LLM 调用，还会因为 `target_type` 过滤缩小检索面。`enableTrace` 默认 false，需要拆解时显式打开。
- **`healthCheck` 用 OpenAI 兼容的 `/models`**：`/api/tags` 是 Ollama 的接口，对着 oMLX/OpenAI 兼容服务永远 404 → 恒返回 false。
- **共享 `/g` 正则不能直接 `test()`**：`test` 会推进 `lastIndex`，同一个 pattern 下一次调用从中间开始匹配，会漏判（密钥检测这种「宁可多报」的场景尤其危险）。调用前 `regex.lastIndex = 0`，或改用无 `g` 的副本。
- **BM25 的平均文档长度每次检索只算一次**：放在 `calculateBM25` 里就是「每篇文档 × 每个词」都遍历全库一次，复杂度涨到 O(D²·Q)。由 `search()` 算好传进去。

- **调检索参数前先建固定评估集，并在库副本上跑**：检索本身会写库（recallCount、L4 命中会即时晋级 L2），在真库上跑第二轮就不是同一环境了；每次从 `data/raw_fragments_db.lance` 新拷一份副本。评估集与跑分脚本在 `~/.hermes/memory-eval/`（`eval-set.json`、`eval-run.js`），别放 scratch（ 24 小时就清）。题集要覆盖短词/问句/口语指代/精确 + 负样本，期望事实逐条回库校验存在。检索参数（vectorWeight/keywordWeight/minScore/fusionMode/l4Fallback）都已接到配置，做对照实验改 `memory-config.json` 即可，不必改代码。
- **小评估集（几十题）上 1-2 题的差别是噪音**：28 题与 45 题两轮里，权重 0.6/0.4 都是 hit1/MRR 略升、hit5 略降，幅度都在一两道题内 → 别据此改默认值。要下结论得看同一方向是否在多轮/多配置里复现，或者先扩题集。**管线里有 LLM 时单轮数字更不可信**：同一配置三次运行差 2-5 个百分点（模型每次挑的不完全一样），只能逐题对比 + 多轮看方向；单独衡量确定性改动时先把 LLM 那一层关掉（`llmRerank: "off"`）。
- **延迟突变先当诊断信号，不一定是好事**：延迟从 6.5s 掉到 90ms 往往是主力结果变多、L4 兜底不再触发。已确认无效的方向别再试：RRF 倒数名次融合、调低 minScore（0.4/0.3）都比基线差；放宽 LLM 重排候选池（20→40）也无收益、p90 延迟翻倍；MMR λ 0.5/0.6/1.0 差异在噪音内；L4 兜底 always 与 off 命中质量相同，always 只多花 8 秒。最弱的是问句类，要提升应往查询改写/重排走。详细对照表见 `references/retrieval-quality-tuning.md` 第七节。
- **失败题先归因再动手（三分法）**：期望事实在不在 L2（`content LIKE` 数行数）→ 再看放宽到 `retrieve(q, 40)` 排第几。不在 L2 = 数据缺口；在 L2 但前 40 无 = 召回失败；在 40 内但 5 名后 = 排序失败。实测最大头是排序（约六成），且命中全来自 L2、L4 兜底零命中。脚本 `~/.hermes/memory-eval/diag-*.js`，详见 `references/retrieval-quality-tuning.md` 第八节。排序问题的有效解法是 LLM 语义重排（对候选池按「是否回答了问题」重排）：前五命中 51%→72-77%、MRR 0.34→0.68-0.73、问句类翻倍，而所有参数旋钮都无效；设计要点与测量坑见同文件第九节。
- **MMR 在管线里跑两次，改一处等于没改**：`hybrid.mmrRerank()` 排完，`system.retrieve()` 的 `MMRReranker.rerank()` 又按向量余弦排一次。任何「让某类结果优先」的标记（如精确匹配的 `exactMatch`）必须同时接进两处的相关性计算，否则现象是「逻辑跑了、结果没变」而不是报错。
- **精确标识符（哈希/IP/路径/版本号）直接查 L4，不靠向量**：从干净查询里抽「长度≥4 且带数字或分隔符」的串，用 `fragmentStore.searchByKeywords()` 做子串匹配，命中打 `exactMatch` 参与重排；路径要补末段。实测 5 条此类查询从全错变全中，详见 `references/retrieval-quality-tuning.md` 第十节。它只救「用户打出了具体串」的场景，不代表 L4 兜底能替代 L2。
- **别把 L4 兜底当成命中率的保险**：评估集上 20 次命中全来自 L2，L4 零命中；强制常开与关掉质量相同、只多花 8 秒。L4 的价值是查原文细节，不是提召。
- **改某一层的打分/逻辑前先确认那层有数据**：L3 归档为空时，把 L3 的名次分换成真实余弦在指标上一点变化都没有，容易误判成「改动无效」。先 `countRows()` 逐层看条数再解读结果。

### 改源码的通用坑（审计修复时反复踩）

- **全面审查要覆盖三处代码，只审 `src/` 会漏掉一半写入路径**：核心库 `src/`（40 个文件、万级行数）之外，还有 OpenClaw 碎片 hook（`~/.openclaw/workspace/hooks/save-fragment/handler.js` + `hermes-post-llm-call.mjs`）、Hermes 插件（`~/.hermes/plugins/daqiang/__init__.py`，Python）、CLI（`bin/ov.js`）和 `scripts/` 下的运维脚本。分派并行子代理按子系统审查时，子代理的总结是自述不是证据：每条结论都要自己回源码看行号核实，分清「确证」与「可疑」，再汇总给大哥。
- **LanceDB SQL 过滤：camelCase 列名只能加反引号，双引号是字符串字面量**：`where('`sessionId` = ...')` 对；`where('"sessionId" = ...')` 不报错但把 `"sessionId"` 当字符串，比较恒为假 → 静默返回空数组（比报错更难查）。在 `valuesSql` 表达式里同理：`` `usageCount` + 1 `` 对，`"usageCount" + 1` 报 `Cannot coerce arithmetic expression Utf8 + Int64`。未加引号的 camelCase 会被 DataFusion 小写化 → `No field named sessionid`。但反引号只用于 `where`/`valuesSql`：`select([...])` 的列名列表不吃反引号，`select(["`sessionId`"])` 报 `Expression is not valid: ``sessionId```，那里写裸列名 `sessionId`。
- **解析 Arrow 列一律复用 `db-utils` 的 `parseTags/parseEmbedding/parseSourceFragments`**：LanceDB 读回的 List 列是 Arrow Vector（有 `toArray()`），各 store 里手写的「只认数组/JSON 字符串」版本会让 tags/triggers 静默读成空。
- **整表搬运/替换 L2 时，Arrow Vector 不能原样写回**：`query().toArray()` 的 `embedding` 是 Arrow `Vector`，直接 `add()` 不报错但全写成 NaN（向量检索全废，`createIndex('embedding')` 还会报 kmeans `Option::unwrap()` panic）；先 `Array.from(r.embedding)` 再写，写完逐行校验 `Number.isFinite`。delete+add 还会连带删掉向量索引，必须 `createIndex('embedding', { numPartitions })` 重建，并用 `listIndices()` 确认 `embedding_idx (IvfPq)` 还在。完整迁移步骤见 `references/l2-migration-and-vector-integrity.md`。
- **迁移 L2 后 L1 不会自动更新**：`createMemorySystem` 初始化只构建 L1 结构，不重新同步内容。迁移脚本要在同一进程里 `ms.memoryMD.syncFromLayer2()` 再 `flush()`，否则 DREAM_MEMORY.md 仍是旧记忆的快照。同步前先确认 L2 行数与非有限向量都已查过，别把坏数据写进热缓存。
- **`catch` 里别只 `return 默认值`**：`getSignalStats` 曾因空 catch 长期返回 0，看起来「没数据」其实是查询一直报错。至少 `console.warn` 出原因。
- **测试文件的 LSP 报错不是真错**：`tests/**` 不在 tsconfig 里，LSP 报 `Cannot find name 'describe'/'it'/'expect'` 只是没加载 jest 类型。以 `npx jest` 的结果为准（`tsc --noEmit` 干净即可），别为此改 tsconfig 或加类型包。
- **改默认值要搜整条调用链，不只改字段**：把构造函数的默认值改成 false，但 `retrieve()` 里的 opts 展开还硬编码着 true，行为一点没变。改完 `grep` 该字面量（含对象字面量里的副本），再用真实命令验证。
- **真实 CLI 跑一遍才算验证，单测全绿不算**：`node bin/ov.js stats` 同时验证连接与 schema；`node bin/ov.js search "<真实查询>" --trace` 验证检索链路（看 trace 里有没有意外的 `intent_analysis`、耗时是否异常）。默认值、进程级、Arrow 类型这类问题 jest 盖不到。
- **`memoryStore.add()` 自己生成 id**：传入 Memory 对象的 id 不会被保留，端到端测试里按 content 断言，别按 id 断言（会拿到 null 白查半天）。
- **`addBatch` 必须与 `add()` 同形**：`fragments.addBatch` 的 embedding 要截断/补零到 1024 并转 `Float32Array`；`memory-store.addBatch` 的 nullable 字段写空串/空数组而不是 `undefined`。另外批量路径**跳过语义查重与内容覆盖闸**，只适合确定不重复的导入，需要查重就逐条 `add()`。
- **L1 解析评分要支持小数**：`(\d+(?:\.\d+)?)` + `parseFloat`。只匹配整数会在 L1↔L2 round-trip 时把 0.85 抹成 0。
- **patch 工具会把整个文件的换行统一**：文件里混着 CRLF/LF 时，改一处会带出全文件 diff。改完 `file <路径>` 检查，`perl -pi -e 's/\r\n/\n/g'` 归一，再确认 `git diff --stat` 只剩真实改动。
- **`ProfileStore.init()` 的 catch 只吞「表不存在」**：其他错误原样抛出（用 `isTableNotFound`），否则连接损坏会被静默重建成一张空表。表 getter 也一律先 `ensureConnected()`，close 之后还能自动重连。
- **收紧「表不存在」这类宽匹配前，先打印真实错误消息**：`isTableNotFound` 曾 match 裸 `not found`，会把「列不存在」也吞掉、让调用方去建表掩盖真问题。改之前用一次性探针确认措辞（`node -e` 里 connect 到临时目录再 openTable 一个不存在的表，打印 `e.message`），别凭猜测写正则。
- **连接就绪用独立标志，不要拿 `conn` 当判据**：`LanceDBClient` 用 `initialized` 标志 + `initPromise` 串行化 init；init 中途失败要清表缓存并复位标志，下次调用才能重试（否则「已连接但表没建全」的半状态永远卡住）。`close()` 先等正在进行的 init，再真正调用表/连接的 `close?.()` 并复位状态。
- **修复后旧测试失败，先判断「旧断言固定的是 bug 还是设计」**：真 bug 就改断言（例如 prompt 超长不再截断、markDreamed 失败后靠 `resetDreamTags` 重试）；但如果旧行为是刻意的降级设计（召回信号这类辅助数据写失败只记日志、绝不打断检索），就不要为了「更诚实」改成抛错，保留降级并在注释里写明理由。
- **接手未提交的半成品先跑三关，别假设它是完整的**：上一轮留下的工作区改动可能带着编译错误（重复导出之类）或与新行为冲突的旧断言。先 `git status` + `npx tsc --noEmit` + `npx jest`，逐个失败判断是「真 bug」还是「旧测试固定旧行为」，再动手；提交前重跑三关。
- **提交前三关全绿，源码与测试分开提交**：`npx tsc --noEmit -p tsconfig.json` + 全量 `npx jest` + `npm run build`，三关都过再 commit；源码一个提交、测试/文档一个提交，回滚时互不牵连。
- **「Append with different schema」= 代码声明的列类型与真库不一致**：真库里的列多是早期 `addColumns` 迁移出来的 BIGINT/Int64，代码若仍声明 Int32（`dream_attempts` 踩过），所有追加都会失败。以真库 schema 为准改代码声明，并 grep 同一列名的**所有手写 schema 副本**（`lancedb.ts` 和 `fragments.ts` 各有一份）一起改。
- **同族报错「Table and inner RecordBatch schemas must be equivalent」= 老表缺列**：`resources` 真库只有 5 列，代码按 11 列写，资源永远写不进去。修法是打开旧表时先比对列：缺列且表为空 → `dropTable` 后按显式 schema 重建；**有数据则明确报错要求先迁移，绝不擅自删数据**。别只改代码去迁就旧表（会丢 title/tags/score 等功能）。
- **验证 schema 类修复必须用真库副本，新建临时库证明不了**：测试建的新库是按代码 schema 建的，代码和库天然一致，永远测不出「代码 vs 真库」不一致。`cp -R data/raw_fragments_db.lance /tmp/<临时目录>/` 后用 `dist` 跑真实写入路径（add + 读回），确认无误再删副本；不要直接在真库上试写，也不要只跑 jest 就宣布修好。仓库自带 `scripts/smoke-db-copy.js <副本路径>`：逐表 add→读回（碎片、L2 单条/批量、归档、事件、画像、资源、技能、信号），会拒绝指向真库，期望 9/9 全过。
- **重启后要确认进程真的加载了新 dist**：`ps -o lstart= -p <pid>` 的启动时间必须晚于 `stat -f%m <dist 文件>` 的构建时间。同名 LaunchAgent 重启后仍可能是旧实例，光看「PID 变了」不够。
- **算条数/判存在用 `countRows(filter)`，聚合查询用 `select([...])`**：不必 `toArray()` 读整行（带 1024 维向量的表最亏）。注意 `countRows(where)` 只在真实 `Table` 上有；`toTable()` 包装后的类型声明是零参，要 `(table as any).countRows(where)`。
- **改查询链会打穿测试里的手写假表**：把 `where().toArray()` 改成 `where().select([...]).toArray()` 或改用 `countRows` 后，测试里 `{ query: () => ({ where: () => ({ toArray }) }) }` 这类最小假表会静默返回 undefined/0。先 grep 测试树里对应的假表，把链上每个新方法补齐，再单跑该测试文件。
- **新增源码行没配测试会把覆盖率拉到门槛之下**：脚本名是 `npm run test:cov`（不是 test:coverage）；jest 的 global threshold 按四列分别卡，改完代码看 `All files` 整行，别只看语句一列。
- **全表扫描换向量短名单时必须保留全表兜底**：语义查重改成 `vectorSearch(emb).limit(20)` 先捞候选、再在 JS 里精确算余弦；检索抛错（空表/无索引）就退回 `query().toArray()`，优化不能改变「查不到就放行」的语义。
- **LIKE 关键词拼接要转义 `%`/`_`，且先用真实库验证转义语义**：关键词带 `100%`、`snake_case` 时不转义会匹配一堆无关碎片；但凭直觉写 `\%` 如果不被方言支持，会从「过宽」变成「什么都匹配不到」。DataFusion（LanceDB 默认反斜杠转义）实测有效：在临时目录建小表跑 `content LIKE '%100\%%'` 只命中 `100% done`，`'%snake\_%'` 只命中 `snake_case`。改 SQL 字符串语义前一律先这样打一枪。**不要写显式 `ESCAPE '\'` 子句**：该版本 lance-datafusion 直接报 `LIKE does not support escape_char` 让整个查询失败；反斜杠转义本来就是默认行为，不加子句即可。拿不准时用「宽松 LIKE 预筛 + JS `content.includes(query)` 精确过滤」，小表足够快且不依赖方言。
- **改打分口径前先量真实分布**：把「名次分」换成真实余弦前，先只读量一遍真库（真库 embedding + 本地 embedding 服务算 top20 余弦）——bge-m3 的余弦挤在 0.71–0.86 的高位，而名次分是 0.5–1.0 均匀铺开，直接换会让 `minScore=0.5` 的过滤近似失效（召回变多、精度交给后续排序）。有数再决定要不要同时调门槛，别凭感觉。
- **锁文件 `openSync(path,'wx')` 的 catch 只把 `EEXIST` 当竞争**：权限、磁盘满等错误伪装成「锁被占」会让做梦永远静默不跑，其它错误要打日志。
- **写文件/日志流必须挂 `error` 监听**：`fs.createWriteStream` 的 `error` 事件（ENOSPC/EACCES）没人监听就是未捕获异常，直接带走整个进程（gateway 连坐）。日志写失败只该 warn，不该影响主流程。
- **后台写线程的单次调用超时必须小于 shutdown 的 join 超时，失败要重试并 warning**：插件 `_write_loop` 若单次 CLI 调用可卡 90 秒，`shutdown` 只 join 3 秒就必然留下残余线程；单次超时降到十几秒、join 留一次调用的余量，重试耗尽时用 warning 记下内容开头，别用 debug 级别静默丢写。
- **批量解析外部内容逐条兜底**：整段 `JSON.parse` 一条坏条目就丢整批记忆；按条目 try/catch，跳过坏的、其余照常解析。
- **递归遍历大批条目要防栈溢出**：深递归遇大数组抛 `RangeError`，异常冒泡整批失败；改显式栈或加深度上限。
- **`close()` 之后 init 可能还在跑**：关闭期间继续写表会报晦涩错误（或半状态）；await 进行中的 init 或置 closed 标志再拦，别让「已关闭」的实例继续干活。
- **「记账」动作只在真正成功后执行**：`markDreamed` 这类标记无条件执行，会把失败的条目当成已处理，永远不再重试。

### Cron 下次执行时间

按天推进再在当天内找时分（先匹配 month/day/weekday，再取 hour/minute），不要「逐分钟扫 24 小时」：周/月表达式在 24 小时内一定搜不到，会退回 `now+24h`，让每周任务变成每天触发。

**越界字段直接抛错（2026-12-19 改）**：`parseCron('99 * * * *')` 现在抛 `Invalid cron field value`，不再静默丢弃（否则 `0 25 * * *` 这种笔误会退化成「每天都在某个时刻跑」）。整个字段解析为空也抛错。`CronScheduler` 的并发上限按 job 自身的 `maxConcurrent` 计（不是全局），手动 `triggerJob` 与定时执行共用同一条执行/计数路径。

**时区**：`getNextRunTime(cron, from, timezone)` 按配置时区的墙上时间解释，不要跟宿主本地时区跑（东京 VPS 是 UTC+9，会差一小时）。做法：用 `Intl.DateTimeFormat({ timeZone })` 取墙上时间各字段 → 只在「日历」上推进（用 `Date.UTC` 表示目标时区日期）→ 候选墙上时间用「先按 UTC 猜、再按偏移校正两次」换回时间戳（第二次校正是为了跨夏令时）。两个坑：`Intl` 在部分 ICU 下把午夜给成 `hour=24`（取 `% 24`）；`scheduleJob` 必须把 `job.config.timezone` 传进去，否则配置项形同虚设。

### 通用表访问
```typescript
// LanceDBClient 有 openTable() 用于动态访问
const table = await this.db.openTable("profiles");
```

### Hook 状态检查（2026-08-24 新增）
**常见问题**：save-fragment hook 可能未运行，导致不捕获新对话。

**检查方法**：
```bash
# 查看 hook 进程是否在运行
ps aux | grep "handler.js" | grep -v grep

# 查看 last_processed_timestamp.json
cat ~/.openclaw/workspace/hooks/save-fragment/last_processed_timestamp.json

# 手动启动 hook（如果需要）
cd ~/.openclaw/workspace/hooks/save-fragment && node handler.js &
```

**已处理数据**：`last_processed_timestamp.json` 记录每个 session 的最后处理时间戳，重启后自动恢复增量处理。

### ⚠️ 碎片写入源已从 jsonl 换成 SQLite

OpenClaw v2026.10.7 起 session 不再写 `agents/<agent>/sessions/*.jsonl`（目录里 jsonl 数量 = 0，只剩 `.trajectory-path.json` 指针），
对话存进 `~/.openclaw/agents/main/agent/openclaw-agent.sqlite` 的 `transcript_events` 表。
旧的 `save-fragment/handler.js` 还在扫 jsonl → **永久读不到新对话 → 碎片断流**。

症状很隐蔽：大强照常回话（transcript 完整），但 `raw_fragments` 里它的最新一条停在升级那一刻。
`~/.openclaw/workspace/hooks/save-fragment/hermes-post-llm-call.log` 照旧在长（那是 Hermes 插件写的，不是这个 hook）。

判断 hook 是新版还是旧版：**看 `last_processed_timestamp.json` 的 key**
- 新版：`"35bdf71c-0baa-..."`（纯 session_id）
- 旧版：`"~/.openclaw/agents/main/sessions/35bdf71c-....jsonl"`（完整路径）

改造要点（已完成，改代码时照着这个改）：
- 数据源：`SELECT session_id, MAX(created_at) FROM transcript_events GROUP BY session_id`
- 解析：`event_json` 明文；为 NULL 时 `event_zstd` 用 **`zlib.zstdDecompressSync`**
  （Node 22.15+ 内置，不需要 `zstandard` 包）。消息格式与旧 jsonl 完全一致，过滤规则可原样搬。
- 触发：`fs.watchFile` → 定时轮询（`setInterval` + hook 事件即时触发），5 秒级足够
- 摘要防重：原来靠往 jsonl 末尾追加 `SESSION_SUMMARY_MARKER`，改后写独立文件 `summarized_sessions.json`
- **迁移 `last_processed_timestamp.json` 的 key 必须做**：把旧路径 key 去掉目录和 `.jsonl` 后缀转成 session_id，
  否则每个 session 的 `lastTs` 都是 0 → 163 个历史会话全量重跑 → 重复写入几千条碎片污染记忆库。
- 用 `node:sqlite` 的 `DatabaseSync(path, { readOnly: true })`，gateway 正在写也能读

验证：改完直接 `node handler.js` 跑一次（它会常驻，用 `subprocess.run(timeout=)` 限时即可），
然后查 `raw_fragments` 里 `agent='openclaw'` 是否多出今天停流之后的消息。
改完要重启的是 **hook 自己的 LaunchAgent**，不是网关：hook 是独立进程 `com.xu.memory-hook`（PPID 1，`launchctl list | grep memory-hook` 可见），`launchctl kickstart -k gui/$(id -u)/ai.openclaw.gateway` **不会**重启它（实测网关换了新 PID，hook 还是两天前的老进程）。正确做法：
```bash
launchctl kickstart -k gui/$(id -u)/com.xu.memory-hook
ps -o pid,lstart,command -p $(pgrep -f "save-fragment/handler.js" | head -1)   # 确认启动时间变了
tail -5 ~/.openclaw/logs/memory-hook.err.log   # 健康日志：[SF] 已恢复 N 个 session 时间戳 / 轮询已启动
```
判健康别只 `tail`：旧错误会一直留在日志里，容易把修好之前的报错当成现行故障。先 `grep -n "SQLite 轮询已启动" <log> | tail -1` 拿最后一次重启的行号，只统计它之后的行（`tail -n +<行号>`）里有没有 `processSession 失败` / schema 错误；再对照 `ps -o lstart=` 与 `dist/index.js` 的 mtime 确认加载的是新构建。
改了 handler 的取数机制后，**同一个 commit 里同步改 `HOOK.md`**：它曾长期写着 `fs.watch` 监听 jsonl，实际早已是 SQLite 每 5 秒轮询，新人排障会被文档带偏。

### parseEmbedding / parseTags 必须处理 Arrow Vector
```typescript
// db-utils.ts 中的解析函数需要处理 Arrow Vector 类型
export function parseEmbedding(embedding: any): number[] {
  // Arrow Vector 有 toArray() 方法
  if (typeof embedding?.toArray === 'function') {
    return embedding.toArray().map((v: any) => Number(v));
  }
  if (Array.isArray(embedding)) {
    return embedding.map((v: any) => Number(v));
  }
  // ... 其他情况
}

export function parseTags(tags: any): string[] {
  if (Array.isArray(tags)) {
    // 过滤 null 和空字符串（LanceDB nullable 列可能含 null）
    return tags.filter((t: any) => t !== null && t !== undefined && t !== '');
  }
  if (typeof tags?.toArray === 'function') {
    const arr = tags.toArray();
    return arr.filter((t: any) => t !== null && t !== undefined && t !== '');
  }
  // ... 其他情况
}
```
**⚠️ 2026-08-24 修复**：LanceDB 返回的 Arrow Vector 不会自动转换为 JS 数组，必须调用 `toArray()`。

**⚠️ 返回的不是普通数组，是 TypedArray**：`toArray()` 给的是 typed array，`.map()` 之后仍是 `Float32Array`，`Array.isArray()` 为 **false**。任何拿向量做比较的代码（查重、近重复分组、聚类）都必须接受 `ArrayLike<number>`，只认 `Array.isArray` 会让真实库里每一条都被判「不可比较」而**静默失效**（不报错、只是永远合并 0 条）。对应的单测也必须用真实读回来的数据或显式 `new Float32Array(...)`，用 `new Array(n).fill(0)` 这种普通数组测不出这个坑。

### 循环依赖处理
```typescript
// 在 system.ts 中使用动态 import
const { EventExtractor } = await import("./dreaming/event-extractor");
```

### BigInt vs Number 陷阱（写用数字、读回 BigInt）
- 写：时间戳/计数一律用普通数字（`Date.now()`、`0`、自增前先归一），别直接喂 BigInt 字面量
- 读：Int64 列（`evidence_count`、毫秒时间戳等）从 LanceDB 读回来是 **JS BigInt**，直接参与 `+1`、`- now`、拼 JSON 会抛 `Cannot mix BigInt and other types`。读边界（如 `profile.ts` 的 `_getByKeyRaw`/`_parseFacets`）先 `Number()` 归一再算术/序列化——部署栈（LanceDB 0.10.0 + Arrow 12.0.0）上实锤；下面旧版“不支持 BigInt”的说法只对当年试过的 0.18 组合写路径有效
- LanceDB 0.18.0 + Arrow 17.0.0 **不支持 BigInt**！
- 创建表时：`createdAt: Date.now()` 而不是 `BigInt(0)`
- **盘点和排序先归一**：归档表 `archived_memory` 的 `demotedAt`/`lastReferenced`/`nextReviewAt` 都是 Int64，`sort((a,b) => b.demotedAt - a.demotedAt)` 和 `new Date(r.demotedAt)` 都直接抛 `Cannot convert a BigInt value to a number`；统一 `Number(r.demotedAt)` 再用。该表没有 `createdAt`/`type` 列，按时间盘点只能用 `demotedAt`。

### L4 碎片查询：两段式投影 + 游标语义（2026-12-15 修）

- **JS Query API 没有 ORDER BY**：要「最老的 N 条」只能两段式 —— 先 `where(filter).select(["id","timestamp"])`（列存，不读 embedding）→ JS 排序截断 → `where("id IN (...)")` 回表取整行。整表 `toArray()` 再 slice 会把每条 1024 维向量都读进内存。纯计数只 `select(["id"])`。
- **时间游标用 `>=`，别用 `>`**：同一毫秒的碎片被批大小截断时，`>` 会让剩下的永久跳过。重复取到的已处理碎片会被 `is_dreamed` 过滤掉；调用方（DreamLoop）用本轮已试 id 集合防同批死循环，跨轮仍会重试。
- 按 id 拼 SQL 一律 `escapeString(id)`；`checkpoint.save` 用 tmp + rename 原子写（写到一半被 kill = 半截 JSON = 整轮进度全丢）。

### Fragment TTL 规则
```
条件（全部满足）→ 标记 expired
├── is_dreamed = true
├── timestamp < now - TTL（默认 365 天）
└── recallCount == 0（从未被检索过）
```

豁免：已被晋升为 Memory / 被 L2 或 L3 引用为来源 / recallCount > 0 / 包含关键词的碎片不删。

**过期后同一轮做梦即物理删除**：`deleteExpiredFragments()` 直接删 `is_expired=true` 的全部碎片（`fragments.ts:486`、`dreamloop.ts:679`），没有额外年龄缓冲。之前那版带 `cleanupAgeDays=90` 参数是死代码：`is_expired` 唯一的置位路径就是 TTL（180 天），进到删除那步时 90 天条件必然成立。判断某参数是不是死的，要 grep 该字段的所有置位路径（`markExpired`、`is_expired: true`），别只看注释写的意图。被问「L4 为什么突然少了一千多条」按实际行为答：TTL 清理，不是丢数据；原文删掉后只剩 L2/L3 里的提炼内容。

### EventExtractor → ProfileStore Pipeline (Fixed 2026-07-15)

**Before**: EventExtractor extracted events into EventStore but nothing consumed them.

**After**: DreamLoop now has a `profileStore` parameter. After event extraction, fact/decision/preference events are upserted into ProfileStore as facets. This makes events available via `getProfileContext()` which is injected into retrieve() calls.

```typescript
// In DreamLoop.run():
if (this.eventStore && totalProcessed > 0) {
  const extractedCount = await extractor.extractAndPersist(dreamedIds);
  // Step 3b: upsert events to ProfileStore
  if (this.profileStore && extractedCount > 0) {
    const facts = await this.eventStore.getByType("fact");
    const decisions = await this.eventStore.getByType("decision");
    const preferences = await this.eventStore.getByType("preference");
    const facets = allEvents.map(e => ({
      facetType: e.eventType === "decision" ? "preference" : (e.eventType as any),
      key: `${e.eventType}/${e.content.substring(0, 50)}`,
      value: e.content,
      confidence: e.confidence,
    }));
    await this.profileStore.upsertBatch(facets);
  }
}
```

### L4 Fragment Promotion Uses LLM Summarization (Fixed 2026-07-15)

**Before**: `promoteFragmentFromLayer4()` wrote raw fragment content directly to L2 without summarization.

**After**: L4 fragments go through LLM summarization before being written to L2. The `retrieve()` method pre-loads profile context which is passed to the summarizer prompt, giving better-quality summaries.

```typescript
// In system.ts retrieve():
let profileContext = "";
if (this.profileStore) {
  const facets = await this.profileStore.getActive();
  profileContext = this.profileStore.renderContext(facets);
}
// ...
await this.promoteFragmentFromLayer4(r, profileContext);

// In promoteFragmentFromLayer4(fragment, profileContext):
const summaryPrompt = `请从以下对话片段中提炼核心信息...
${profileContext ? `--- 用户画像参考 ---\n${profileContext}\n---\n` : ""}
碎片内容: ${fragment.content}
请只输出提炼后的内容，不要解释:`;
const summary = await this.llmClient.complete(summaryPrompt, "l4_summarize");
```

### DreamLoop Constructor Signature

```typescript
constructor(
  fragmentStore, memoryStore, archiveStore, dreamingService, pruner, signalStore,
  config, eventLogger?, eventStore?, profileStore?  // ← profileStore added
)
```

### EventExtractor 已知问题（2026-07-14）

EventExtractor 已从 DreamLoop 管线写入 EventStore，但下游 consolidate/pruner/TTL 均未消费事件数据。后续开发需将事件接入 consolidate 做加权评分或 pruner 决策。

## Pitfalls / 已知坑（2026-07-16 审计新增）

**配置解析别把合法值 0 当无效**：`parsePositiveInt(env, fallback)` 这类 helper 会把 `DREAM_SCHEDULED_HOUR=0` 改成默认 3。0 是合法值时直接 `parseInt` + `Number.isFinite` + clamp，别复用“正数”校验。

**改做梦代码后必须实跑一轮，单测全绿不算验证**：TDZ / 空字段这类错误只在真实批次路径上触发，jest 里的合成数据盖不到。跑法：
```bash
cd ~/Project/memory-system && set -a && . ./.env.dream && set +a && node --max-old-space-size=4096 dist/cron-dream.js
```
看输出里有没有「本批处理失败」行，以及最后的 `Dream completed: {..."added":N,"processedFragments":M}`（两者都为 0 就是没干活）。先 `npm run build` 再跑，否则跑的是旧 dist。

### Hook 持久运行问题（2026-08-24 发现）
**问题**：OpenClaw Gateway 显示 hook 为 `✓ ready`，但实际 handler.js 进程可能未持久运行。

**原因**：Hook 需要作为持续监听进程运行（fs.watchFile），而非事件触发式。

**检查方法**：
```bash
# 查看 hook 进程
ps aux | grep "handler.js" | grep -v grep

# 查看最后处理时间
cat ~/.openclaw/workspace/hooks/save-fragment/last_processed_timestamp.json

# 手动启动（如果需要）
cd ~/.openclaw/workspace/hooks/save-fragment && node handler.js &
```

**解决方案**：配置 LaunchAgent 作为系统级守护进程（见 `references/hook-status-diagnosis-2026-08-24.md`）。

### Node.js 版本差 0.0.1 也会导致 gateway 秒挂
大强（OpenClaw）严格需要 `node >= 22.22.3`。`22.22.2` 差 0.0.1 直接导致 gateway 启动后秒挂、端口无响应。升级：`brew upgrade node@22`。

### EVENT_PATTERNS 已在 event-patterns.ts 共享
2026-07-16 重构：`EVENT_PATTERNS` 从 `event-store.ts` 和 `event-extractor.ts` 各一份合并到 `src/data/event-patterns.ts` 单一定义。修改事件模式只改这一个文件。

### Memory 接口新增字段（2026-08-24 Phase 1/2）

**Phase 1 - type 字段**：
- `Memory.type?: 'memory' | 'resource' | 'skill'` — 上下文类型分类
- `AddMemoryOptions.type?: 'memory' | 'resource' | 'skill'` — 添加时指定类型
- LanceDB Schema 增加 `type` 列（nullable）

**Phase 2 - L0/L1 摘要字段**：
- `Memory.abstract?: string` — L0 一句话摘要（~50 tokens）
- `Memory.overview?: string` — L1 核心信息概览（~200 tokens）
- `AddMemoryOptions.abstract?` / `AddMemoryOptions.overview?` — 添加时指定
- LanceDB Schema 增加 `abstract` 和 `overview` 列（nullable）
- Dream Loop 自动通过 LLM 生成摘要（generateSummaries()）

**检索支持**：
- `RetrievalOptions.target_type?: 'memory' | 'resource' | 'skill' | 'all'` — 按类型过滤
- `RetrievalOptions.include_abstract?: boolean` — 是否返回 L0 摘要
- `RetrievalOptions.include_overview?: boolean` — 是否返回 L1 概览
- `MemorySystem.retrieve(query, limit, targetType, includeSummary)` — 新增参数
- `HybridRetrieval.loadFullContent(id)` — 按需加载完整内容

**使用示例**：
```typescript
// 保存不同类型
await system.memories.add({ content: '...', embedding: [...], score: 8, type: 'memory' });
await system.memories.add({ content: '...', embedding: [...], score: 7, type: 'resource' });

// 检索时按类型过滤
const memories = await system.retrieve('偏好', 5, 'memory');
const resources = await system.retrieve('API文档', 5, 'resource');
const all = await system.retrieve('搜索', 10, 'all');

// 默认包含 L0/L1 摘要
const results = await system.retrieve('关键词', 5);
console.log(results[0].abstract); // L0
console.log(results[0].overview); // L1

// 按需加载完整内容
const full = await system.retrieval.loadFullContent(resultId);
```

### EmbeddingService 缓存为真正 LRU
`embedding/index.ts` 的缓存淘汰策略改为标准 LRU：命中时移到 Map 末尾（MRU），淘汰时删头部（最旧）。不再暴力切半。

### EmbeddingService embedBatch：真批量 + 失败处理（2026-12-19 再改）
`embedBatch` 一次请求发整批（服务端 `/embeddings` 支持数组 `input`），不再逐条串行。要点：
- 返回的 `data[]` **不保证顺序**，必须按 `index` 重排后再对回输入位置。
- 先查进程内 LRU 缓存，只把未命中的发出去；成功后写回缓存。
- 整批失败先重试一次，仍失败再退化为逐条兜底；单条仍失败返回 `null` 并 `console.warn` 计数。
调用方必须处理 null：合并路径遇到 null 抛错跳过本轮（下次做梦重试），ensureEmbeddings 遇到 null 保留原值。**绝不写零向量占位**。

### 过期碎片清理性能陷阱
**根因**：`dreamloop.ts` 过期清理循环内每条都调 `getAll()` + `getSignalStats()` → O(n×m)。
**修复**：2026-07-16 已改为预加载 Set + 批量查询。如果看到 cron.log 有长时间卡住，检查是否用了旧版代码。

### getStats() 不应全量加载记忆算行数
**根因**：旧版 `system.ts:getStats()` 调用 `memories.getAll()` 再算行数，L2 记忆多了会卡死。
**修复**：2026-07-16 改为 `count()` + 近似估算（memoryCount * 3）。如需精确行数应单独 API。

### Pruner signalBoost 范围与注释一致
`pruner.ts:signalBoost()` 返回值范围应为 [-1, +2]，与函数注释一致。用 `Math.max(-1, Math.min(2, bonus))` 兜底。

### 飞书通知失败需本地兜底
cron-dream 发飞书报告时 gateway 可能不可达（如大强重启期间）。2026-07-16 加了 `dream_report.log` 落盘兜底，gateway 恢复后可对照排查。

### KMeans 索引质量警告
LanceDB 日志显示数据集 ~3133 条远小于 PQ 索引推荐 65536 条，KMeans 50%+ 簇为空。短期内不影响功能，但向量搜索精度下降。数据量上不去前无法优化。

## State Reference

See `references/openhuman-import-status.md` for latest status. Current progress:
- ✅ Fragment TTL, SafetyModule, Query Rewriting, ProfileStore, EventStore+Extractor
- ✅ Skillify 已退役：`SkillExtractor` 及测试已彻底删除（大哥确认不要这个功能）；skills 表与 `SkillStore` 仍在，检索的 `target_type=skill` 还用它
- ❌ Goal/KPI Tracking：**不做**（大哥拍板），别再当待办提

- See `references/code-audit-2026-07-16.md` for full audit report (2026-07-16): 7 fixes applied, 6 known issues tracked.
- See `references/openviking-comparison.md` for OpenViking integration roadmap (2026-08-24).
- See `references/openviking-integration-phase1.md` for Phase 1 implementation details (type field + L0/L1 summaries).
- See `references/l0-l1-summary-generation.md` for L0/L1 summary generation flow and prompt design.
- See `references/phase4-intent-analysis-traces.md` for Phase 4 implementation (Intent Analysis + Observable Traces).
- See `references/lancedb-schema-troubleshooting.md` for LanceDB schema compatibility issues and solutions.
- See `references/lancedb-schema-fix-2026-08-24.md` for specific fix details (events table schema issue, version numbers).
- See `references/lancedb-best-practices.md` for table creation best practices (2026-08-24).
- See `references/storage-read-fix-2026-08-24.md` for storage read/write issue fix details.
- See `references/hook-status-diagnosis-2026-08-24.md` for hook persistent running issues and solutions.
- See `references/dream-loop-troubleshooting.md` for dream 跑了但产出 0 条的静默失败（JSON 崩坏 + markDreamed 无条件执行）、从 oMLX TRACE 日志取模型原文、碎片/产出/零产出批次统计口径。
- See `references/external-memory-system-borrowing.md` for 评估外部记忆系统（MemoryBear 等）可借鉴的机制与审查硬检查：ACT-R 激活值、合并式遗忘、永久记忆配额、每轮剪枝 prompt、TIME/FACT/HYBRID 冲突检测。
- See `references/audit-2026-12-fixes.md` for 2026-12 全量审查后的修复教训（检索、LLM、embedding、锁、L4 查询游标、hook 摘要）。
- See `references/testing-and-coverage.md` for 测试跑法、覆盖率真实口径（collectCoverageFrom）与 DreamLoop 端到端测试配方。
- See `references/llm-model-selection-and-fallback.md` for 做梦模型选型对照（4B / 9B / 云端）、带标准答案的评测方法、主备回退配置与验证探针。
- See `references/dream-compression-tuning.md` for 做梦压缩度：怎么量（冻结样本 + 硬事实召回）、规则措辞的实测对照、`DREAM_BATCH_SIZE`/`DREAM_LLM_MAX_TOKENS` 旋钮、sourceIds 溯源。被问「压缩太狠会不会丢信息」先读它。
- **评估 L4→L2 不要拿「覆盖率」当质量分**：L2 是精炼层，覆盖率越高说明压缩越失效（把寒喧、日志都搬进 L2）。有意义的指标是「带硬事实的碎片，事实有没有保住」，纯寒喧/日志本来就该丢。覆盖率只能用来回答「这些内容去哪了」，不能用来宣布「变好了」。同理，未进 L2 的碎片不必反复重跑做梦追讨：L4 原文仍在、检索时兜底，单轮重试实测只能救回三分之一且收益递减。
- **字符串召回指标在全量规模上会饱和，必须限制比对范围**：拿「碎片硬事实是否出现在整个 L2 语料里」做全库对照时，语料一大，随便一个标识符都能在别处出现，两边都接近 100%，指标失去区分度。正确做法是把事实比对限制在「引用了这条碎片的记忆」里（按 sourceFragments 建组），拆成两个独立指标：覆盖（有没有记忆声称来自它）和保真（声称来自它的记忆里事实保住了多少）。小样本对照可以用整库匹配，全量对照不行。

---

## 命令行入口（ov CLI）

```bash
cd ~/Project/memory-system
node bin/ov.js stats              # 统计：碎片 / 记忆 / 归档
node bin/ov.js search "关键词"      # 混合检索，返回 L0 摘要 + L1 概览
node bin/ov.js add "要记的内容"     # 手动写一条 L2 记忆（score=5, type=memory）
node bin/ov.js pinned             # 列出永久记忆
node bin/ov.js pin <id> [id...]    # 钉住：豁免降级 / 容量治理 / TTL
node bin/ov.js unpin <id> [id...]  # 取消钉住
node bin/ov.js invalidate <id>     # 标失效（被新事实取代，检索不再召回，可逆）
node bin/ov.js validate <id>       # 恢复有效
node bin/ov.js delete <id> [--yes] [--with-sources] [--no-backup]
                                  # 真删除（默认只预览；--with-sources 连 L4 来源碎片一起删，否则做梦会再提炼回来）
node bin/ov.js invalidated         # 列出已失效的记忆
```

### 永久记忆（pin）的使用口径

`isPermanent=true` 的记忆不参与 pruning、L2 容量治理和 TTL 过期，只有手动 `unpin` 才会解除。

- **按需钉，不要按关键词批量钉**：拿「密码|端口|路径|token」这类正则扫全库会命中上百条，其中绝大多数是排查日志；钉进去等于把过期噪音永久化。
- **只钉不会过期的操作事实**：服务地址/端口、SSH 密钥路径、机器规格、身份分工、代理/API 用法。带「当前版本」「内存占用」「现在状态」的条目不要钉，版本一升就是错的永久记忆。
- 用户说「这个记住别再问」时当场钉，并顺带确认同一主题下有没有已经过时的旧条目（旧的先 unpin 或清理，别新旧并存）。
- 查询永久记忆的 SQL 用反引号：`query().where('`isPermanent` = true')`（大小写敏感列名，细节见 `references/lancedb-schema-troubleshooting.md`）。

- 2026-10-24 修：`bin/ov.js` 之前从不调用 `system.close()`，跑完会一直挂着（LanceDB 连接 + cron 定时器不释放），必须 Ctrl+C。已在 `finally` 中补 `await system.close()`，现在 ~3 秒跑完自动退出。**参数错误分支也别用 `process.exit(1)`**（直接终止进程、跳过 finally），用 `process.exitCode = 1; return;`。
- 依赖 oMLX（`localhost:28789`）存活：embedding = `bge-m3-mlx-4bit`（1024 维），**LLM 摘要 = `Qwen3.5-4B-MLX-4bit`，也走 oMLX（不是 18789 gateway）**。LLM 连接由 `src/dreaming/llm.ts` 从项目根 `.env` 读（`LLM_API_KEY/LLM_BASE_URL/LLM_MODEL`，三者缺一不可，缺了直接 throw）；换 LLM 模型 = 改这个 `.env`。
- **旧入口已失效**：`~/.openclaw/workspace/skills/daqiang-memory/cli.js` 不存在了——那个软链指向 `Project/memory-system/skills/daqiang-memory`，该目录 8/11 被归档，软链已于 2026-10-24 删除。技能内容见 `~/.hermes/skills/.archive/openclaw/daqiang-memory/SKILL.md`。
- `ov` 的未知子命令必须报错并 `exit 1`（曾静默退出 0，打错命令看起来像成功了）；`ov search --trace` 打印的是 `TraceableHybridRetrieval.getLastTrace()` 缓存的 trace，不是实时重跑。
- **CLI 任何命令（包括 `--help`）都不是只读的**：启动即连真库、`syncToLayer1()` 会重写 `DREAM_MEMORY.md`（L1 是 L2 的缓存视图，内容不丢但文件确实被写）。「用 CLI 只读验证」时心里有数，别把它当作 untouched 的操作；跑完 `git status` 确认没有意外改动。

## L2 垃圾记忆防护（2026-10-24 修复）

**清理「原始对话」类 L2（插件直写的 `USER: …\nASSISTANT: …` 合并串）**：先只读审计再动手，别直接删。判据是「L4 有没有原文」，但 L2 是合并串且被截到 4000 字，整串比对必然对不上：拆成 USER/ASSISTANT 两半分别核对，截断的标待定；两半都缺的再对 L4 做前缀模糊核对，仍缺的转 L3 归档而不是删（可能是唯一副本）。清理脚本默认预览，`--apply` 才动，删前把要动的行全量导出 JSON 到 `backups/`。

**归档 ≠ 搬走**：`archives.add()` 只写 L3，不会删 L2。跑完「归档」选项后 L2 条数不变是正常的，必须再逐条确认 L3 里都有，然后 `memories.deleteBatch()` 才真正移出热区；顺序反过来（先删后写）一旦写失败就是不可逆丢数据。

### ⚠️ 摘要会主动丢弃闲聊（2026-10-25 定案，非 bug 是取舍）

**症状**：问「昨天聊了什么/讲了什么笑话」，L2 里查不到，只剩「用户请求讲笑话」这种空壳。

**排查走过的四个弯路（别再重复）**：
1. ❌ 以为「摘要丢正文」→ 其实碎片成对存在（USER 一条、ASSISTANT 一条），正文没丢
2. ❌ 以为「prompt 的 [来源] 语义错位导致不合并」→ 实测原封 prompt 喂成对碎片，模型能正确产出 5 条含完整内容
3. ❌ 以为「dedup 0.85 阈值误杀」→ 实测同批 5 条相似度仅 0.71-0.83，一条都没被删
4. ❌ 以为「那批碎片不含笑话」→ **把 UTC 当本地时间**，`09:16:31Z` 是本地 17:16，比批次早 16 小时，就在批次里

**真正根因**（实验坐实）：`DREAM_PROMPTS.summarize` 写着「过滤无实质信息的废话」，模型据此把讲笑话/闲聊判为废话**主动过滤**。构造 32 条真实碎片（含笑话那对）重跑，产出 5 条全是技术讨论，笑话 0 条。

**这是设计取舍不是 bug** —— 系统在「记技术」和「记闲聊」之间一直选技术。

**方案 C（2026-10-25 落地，2026-12-19 取消）**：曾要求每批摘要额外强制产出 1 条流水账
- **取消理由**：L4 原始碎片本来就存全文，L2 是该被精炼的层、不该兼职存原文；且实测 L2 2000 条里流水账只剩 4 条，本来就活不下来
- 想查「昨天聊了什么闲事」的细节：直接查 L4 原文（`content LIKE '%关键词%'` 或向量检索），不要再往 L2 塞流水账
- 代码里 `isConversationLog` 仍保留：识别库里的老流水账，防 supersede 误杀

**路 B 会补刀**：`retrieve()` 命中 L4 碎片时 `promoteFragmentFromLayer4` 单条摘要。检索按相关性返回，成对碎片里往往只返回 USER 那条 → 单独摘半句话 → 必出「用户请求 X」空壳并 markDreamed。排查 L2 垃圾时先看 `sourceFragments` 指向 user 还是 assistant。

**排查手法**：`sourceFragments` 反查是最硬的证据链 —— 按碎片 id 反查 L2 谁引用了它，比按关键词搜内容可靠得多。


**症状**：L2 里反复出现内容为「无法提炼有效内容」「No information to extract」「健康检查测试-xxx」的记忆，而且删掉后又会长出来，搜索时稳居第 1-3 名，把真答案挤下去。

**根因**：`system.ts` 的 `promoteFragmentFromLayer4()`（路 B：L4 碎片即时晋级 L2）没有质量校验 —— LLM 提炼失败时输出「我提炼不出东西」，这段拒绝回复被当成记忆内容写进 L2。

**修复**：
1. 新增模块级 `REFUSAL_PATTERN`，匹配模型拒绝措辞（无法提炼/未能提炼/无可提炼/no information to extract/no meaningful content 等）
2. `promoteFragmentFromLayer4()` 中：`cleaned.length < 10 || REFUSAL_PATTERN.test(cleaned)` → `markFailed([id])` + `return`，不写 L2
3. LLM 调用异常时也 `return`，不再「降级用原文」（原文可能是垃圾）
4. `hybrid.ts:searchLayer4Fallback()` 给结果补 `isFailed` 字段，让 promote 能跳过已失败碎片，避免每次检索白调 LLM

**⚠️ 正则别写宽**：第一版把「占位符」「未包含…信息」「测试文本」写进拦截词，误杀了真实技术结论（如「LanceDB 建表需要 dummyData，空字符串作为占位符」）。**只拦模型表明"无法提炼"的句式，不要拦正常内容里出现的名词。**

**配套清理脚本（已从仓库移除）**：`cleanup-junk.js` / `cleanup-test-fragments.js` 是一次性脚本，2026-12-15 的 `942b0fd` 已把它们连同其它诊断脚本从 `scripts/` 删掉（现在只留 backup / optimize-db / dedupe-fragments-v2 / redream-all / signal-report / smoke-db-copy）。要临时用就从 git 历史取：
```bash
cd ~/Project/memory-system
git show 942b0fd^:scripts/cleanup-junk.js > scripts/cleanup-junk.js      # 随时可删
node scripts/cleanup-junk.js            # 只报告
node scripts/cleanup-junk.js --delete   # 确认才删
```

**⚠️ 第二个回流路径：L3 归档层（2026-10-24 发现）**

清完 L2 后壳还会回来——因为 `restoreFromLayer3()`（检索命中归档记忆时恢复回 L2）原样搬运 content，而 `archived_memory` 里也存着大量壳（实测 308 条中 81 条）。已在 `restoreFromLayer3()` 加同样的剥壳。

清洗归档层：`node scripts/cleanup-json-shell.js --l3 --apply`（脚本已随 `942b0fd` 移除，取法见上；注意归档表没有 `createdAt`/`abstract` 列，查询只能 select `id, content, score`）。

**剥壳函数**：`src/system.ts` 导出 `unwrapJsonText(raw)` —— 只认「整段就是一个 JSON」，半截/畸形返回 `null` 让调用方保留原文（绝不因解析失败丢数据）。支持：标准壳、嵌套 facts 数组（多条用；连接）、`message`/`summary` 等字段、集合写法 `{"只有内容"}`、双层转义引号；拒绝：flag 型 `{"x": true}`、纯标识符（`check_status`）、短于 5 字的内容。单测：`node scripts/test-unwrap-json.js`。

**已知残留问题（2026-12-19 实测已大幅收敛）**：L2 的裸 JSON 外壳只剩 3/2015 条（L3 0 条，L1 文件里那 2 行是配置和做梦结果、不是记忆）。早前记的「约 15%（145 条）」已过时，别再引用旧比例。规矩：报这类比例前先直连真库实数（统计 `content` 以 `{` 开头且能 `JSON.parse` 成对象的行），逐层都数；只有个位数就不值得写清洗脚本。若再变多，清洗方案：解析 JSON 取出 content/核心信息 字段回写 content，shell 丢弃。

## 稳定性与容量治理（2026-10-24 修复）

### 1. 做梦进程防挂死
原 `dreamloop.ts` 的 `while(true)` 里，`getUndreamed` 失败只 sleep+continue，**无重试上限、无总时长保护**；`cron-dream.ts` 也没有超时 kill。一次持续故障 = 进程挂一夜 + 锁不释放 = 后续几天做梦全被静默拒绝。

现在三层保护（都可用环境变量调）：
| 变量 | 默认 | 作用 |
|---|---|---|
| `DREAM_MAX_CONSECUTIVE_FAILURES` | 5 | 连续查询失败达上限 → 提前退出 |
| `DREAM_MAX_DURATION_MIN` | 45 | 单轮 dream 总时长上限 |
| `DREAM_MAX_RUNTIME_MIN` | 50 | cron-dream 进程看门狗，硬 exit(2)（锁由 exit 钩子释放） |

提前退出时**保留 checkpoint**（不 clear），下次自动续传；同时跳过事件提取/过期清理。

### 2. L2 容量治理（原先只进不出）
`pruner` 原注释写明「旧 L2 记忆不做任何修剪」，`totalDemoted` 恒为 0 —— L2 一天涨 ~90 条，一年三万多条。

现在 `DreamLoop` 新增 Step 2.8：L2 超过 `DREAM_L2_MAX_COUNT`（默认 2000）时，用 `pruner.selectDemotions()` 挑「score ≤ 5 + 创建超 30 天 + 90 天内没被搜到」的记忆降级到 L3，单次最多 `DREAM_L2_DEMOTE_BATCH`（默认 200）条。

**降级 ≠ 删除**：L3 仍在检索范围，被搜到会 `restoreFromLayer3()` 自动升回 L2。降级复用原 id，方便回滚。测试：`node scripts/test-demotion.js`。

### 2b. 失效记忆生命周期（validAt / invalidAt）

新事实取代旧说法时，旧的标 `invalidAt` 而不是两条并存（细节与防误杀护栏见 `references/external-memory-system-borrowing.md` 第 7 项）：

- 写入：`add()` 带 `validAt=now, invalidAt=0`；`markInvalid(id)` / `markInvalid(id, null)` 标失效/恢复
- 召回：`MemoryStore.search()` 默认过滤失效（要全量传 `includeInvalid=true`），FTS 和 L1 热缓存同步排除
- 清理：Step 2.85 把失效超 `DREAM_INVALID_GRACE_DAYS`（默认 7 天）的记忆归档到 L3 后从 L2 删除
- 每次自动失效后要**人工复查**：小模型误杀率高（带标准答案的对照实测：4B 在 4 组「不该失效」里错 2 组，Agnes 错 1 组），错的用 `ov validate <id>` 恢复

### 2c. L3 归档的 180 天复审（只报告 + 续期，绝不自动删）

归档时写 `nextReviewAt = demotedAt + 180 天`。每月维护之后 `cron-dream` 调 `ms.reviewArchivedMemories()` → `ArchiveStore.reviewDueArchives()`：

- 到期条目里 `lastReferenced > demotedAt` 的算「冷藏期间被取用过」，单独计数（归档时两者相等，检索命中才会推高 `lastReferenced`）
- 所有到期条目一律续期 180 天，**从不删除任何数据**：自动删不可逆，先跑半年看报告（被取用比例高就永不自动删）
- 更新 Int64 列用 `valuesSql: { nextReviewAt: String(ts) }`（BigInt 不被 toSQL 支持），`where` 里 camelCase 列名必须加反引号
- 支持 `dryRun` 只看不写；集成测试 `tests/data/archive-review.test.ts` 用临时库验证「到期续期、计数、总数不变」

### 3. L1 全量重建去重
`syncToLayer1()` 是重活（getAll 全部记忆 + 排序 + 重写整个 DREAM_MEMORY.md）。原先 `restoreFromLayer3()` / `promoteFragmentFromLayer4()` 每处理一条就同步一次 —— 一次检索命中 3 条 L4 碎片就全量重建 3 次。

现在改为 `markLayer1Dirty()` 标脏 + `retrieve()` 的 `finally` 里 `flushLayer1IfDirty()` 统一同步一次。实测一次检索固定 2 次重建（启动初始化 1 + 收尾 1）。

### 4. 启动时重建索引导致文件疯狂堆积（2026-10-24 修复，回收 2.8G）
`createFtsIndex()` 和 `createVectorIndex()` 原先**每次启动都无条件 `createIndex()`**，每次都生成新版本文件。实测：

| 表 | 修复前 | 修复后 |
|---|---|---|
| refined_memory | 8989 文件 / 828M（1014 条） | 13 文件 / 8.8M |
| raw_fragments | 2477 文件 / 1904M（12052 条） | 14 文件 / 89M |
| archived_memory | 5258 文件 / 182M | 13 文件 / 3.9M |
| resources（0 条数据） | 3750 文件 / 15M | 5 文件 / 20K |

每次启动浪费 ~48 个文件（6 张 FTS + 4 张向量索引）。修复后实测**新增 0 个文件**。

修法：建索引前先 `table.listIndices()` 查该列是否已有索引，有就跳过。需要强制重建时：
- `FORCE_REBUILD_FTS=1` — 重建全文索引
- `FORCE_REBUILD_VECTOR=1` — 重建向量索引

**注意**：数据大幅增长后 IvfPq 向量索引的召回会略降（LanceDB 会用"索引+新数据扫描"兜底，不漏结果只是慢）。觉得检索变钝时用 FORCE_REBUILD_VECTOR 重建一次。

### 5. 空间回收（optimize）
`node scripts/optimize-db.js [表名...] [--apply]` — compact 小文件 + 清理历史版本，实测回收 2.8G，行数不变。**默认只预览**（打印行数/文件数/占用，不动数据）；`cleanupOlderThan = new Date()` 会删掉除当前版本外的全部历史版本、不可逆，所以必须显式 `--apply` 才执行。

**已接入自动维护**：每次做梦（`cron-dream`）结束后调 `src/maintenance/optimize.ts` 的 `runMonthlyOptimize()`，距上次维护满 **28 天**才执行，marker 文件 `data/.last_optimize`。

- 所有表都成功才更新 marker；有硬失败就下次做梦重试（避免失败后干等一个月）
- 空表报 `Cannot read empty range 0..0` 属正常（旧版本其实已清掉），代码里按 `ok` 处理
- **`archived_memory` 曾 panic（2026-12-15 已解决）**：`lance-index ... ivf/shuffler.rs ... Option::unwrap() on a None value` → `[Optimize] archived_memory 失败: Panic in async function`。根因是：表曾经很大时建过 IvfPq 索引，后来只剩 35 行，索引还在，optimize 重排索引时空簇直接崩。JS API 0.10 没有 `dropIndex`，所以修法不是重建表，而是：备份 35 行 → `table.delete('id IS NOT NULL')` 清空 → 再 optimize（这次成功，顺手把死索引也清掉了，回收 1.3M）→ 重启初始化时因为 0 行 < 256 自动跳过向量索引、只重建 FTS。清空前先核对 L2 里有没有同事实的副本。
- 实测单次全库维护约 14 秒
- 手动强制跑：`runMonthlyOptimize(db, markerPath, { force: true })`

**为什么会长垃圾**：LanceDB 是"只追加不改"存储 —— 每次写入生成新数据文件 + 新版本 manifest，老文件原样保留（像 Git）。删除也是写墓碑。好处是可回滚、多读不打架，代价是文件堆积。三个来源：① 启动重建索引（已修）② 每次写碎片（正常开销）③ 从没 compact 过（本项修复）。实测 raw_fragments 清理前 2477 文件/1904M 装 12052 条，清理后 14 文件/89M —— 95% 是历史副本。

### 5b. 删除数据：精确 id + 版本历史兜底

- **永远按精确 id 删**。用 `content LIKE '%关键词%'` 做条件最危险：关键词也出现在很长的对话摘要里，一次会命中十几条无关记录。先 `query().where(...)` 列出**完整 id + 内容**，人工过一遍再逐条 `delete("id = '...'")`。
- **误删可以恢复，因为 LanceDB 保留版本历史（像 Git）**：
  ```js
  const v = await t.version();          // 当前版本号
  await t.checkout(v - N);              // N = 误删的 delete 次数（每次 delete 产生一个版本）
  const rows = await t.query().where(...).toArray();  // 旧版本里读回原行
  await t.checkoutLatest();
  const schema = await t.schema();      // ⚠ 0.10 是方法 schema()，不是属性
  await t.add(makeArrowTable(rows.map(plain), { schema }));
  ```
  `plain()`：Arrow Vector 字段（embedding 等）用 `v.get(i)` 转普通数组，否则写回报 schema 不匹配。
- **误删后别立刻跑 optimize**：optimize 会清理旧版本文件，清掉就真找不回了。先恢复、确认、再维护。

### 6. 库路径陷阱（重要）
`config.storage.dataDir = <项目>/data/raw_fragments_db.lance`（`loadFixedConfig()` 的绝对路径）——这个**名字像只有碎片表，实际是整个数据库的根目录**，9 张表都在里面（raw_fragments / refined_memory / archived_memory / fragment_signals / profiles / events / resources / skills）。

⚠️ **是 `config.storage.dataDir`，不是 `config.dataDir`**：后者是不存在的字段，`path.dirname(config.dataDir)` 会抛 `The "path" argument must be of type string. Received undefined`（每月维护曾被这个错卡住）。取路径一律用 `config.storage.dataDir`，拿不到就跳过而不是抛异常。

`data/` 下那些 `refined_memory.lance`、`archived_memory.lance` 是 5-6 月的老库残留（空表），不是当前数据。**排查数据时别连错库**。

**清理这些孤儿空壳要先证后删**：逐个 `du -sh` 对比 —— 孤儿 `data/<表>.lance` 是几十 KB 的空骨架（只有 schema + 空 index + 1 个空 data 文件），真数据在 `raw_fragments_db.lance/<表>.lance` 里是 MB 级；确认孤儿确是空壳后，先 `tar czf` 备份再 `rm -rf`。备份 `.tar.gz` 混在 `data/` 里无害（LanceDB 只认 `.lance` 子目录），但碍眼可挪出。

### 7. 零向量污染（低危，机制隐患）

**2026-12-15 起不再产生新污染**：`embedBatch` 单条失败先重试一次，仍失败返回 `null` 而不是零向量；consolidate 的合并路径遇到 null 直接抛错跳过本轮，`ensureEmbeddings` 遇到 null 保留原样。之前的老数据仍在：raw_fragments 4/12052、refined_memory 7/1014、archived_memory 10/308（多为测试数据）。排查脚本 `scripts/check-zero-vectors.js` 已随 `942b0fd` 移除（取法见上「配套清理脚本」）；一句话检查法：读每张表的 `embedding` 列，统计 `arr.every(x => x === 0)` 的行数。

零向量为什么必须杜绝：记录照样入库但向量全 0，向量检索永远搜不到，而且没有标记字段，事后无法识别。

**政策要逐调用方核对，不能只看核心库**：`saveFragment()` 在 embedding 失败时会抛错（正确），但 hook `handler.js` 曾 `catch` 住、写 `new Array(1024).fill(0)` 占位入库（与策略相反，且不报错）——现已改为跳过本条并返回 `null`（id 由内容决定，下轮轮询自然重试）。审查写入路径时把库内所有写碎片/记忆的调用方（core、hook、plugin）都过一遍，看谁在失败时静默降级成默认值。

### 8. L2 重复记忆（2026-10-24 修复）
现象：L2 1016 条里有 23 组完全重复（多出 70 条），"大哥上周去越南出差了" 存了两份。

**两条写入路径查重标准不一致，是根因：**
- 做梦路径（`dreamloop.ts`）只比 `content.substring(0, 100)` —— 长内容前 100 字不同就放行（漏判），前 100 字相同后半段不同又误杀
- 搜索晋级路径（`promoteFragmentFromLayer4`）**完全不查重**，直接 `memories.add()`

**修法**（`src/utils/content-normalize.ts` 提供共用函数）：
- `normalizeForCompare()` — 去空白/标点/统一大小写
- `isDuplicateContent(a, b)` — 归一化后完全相同 → 重复；一方是另一方子串且 ≥15 字 → 重复（子串意味着信息被完全包含；15 字门槛防短句误判）
- 搜索晋级前调 `findDuplicateInLayer2()`（FTS 捞 10 条候选 + 精确比对，不全表加载）；命中就跳过 add 但照样 `markDreamed`
- 做梦路径改用 `normalizeForCompare` + `isDuplicateContent`

**清理脚本** `scripts/cleanup-duplicates.js`（默认只报告，`--apply` 才删，删前备份到 `data/duplicates_backup_*.json`）。实测清理 110 条，1016 → 906，复查归零。

⚠️ **清理策略的坑（踩过一次）**：最初按"脏数据优先删"排序，结果把 307 字的 toluna 完整记录判为"脏"（含 test 关键词），差点用 57 字摘要替换掉它 —— **信息会丢**。正确优先级：
1. 长度差 > 20% → 保留长的（信息完整 > 内容干净）
2. 长度接近 → 挑干净的（"测试记忆：xxx" 让位给 "xxx"）
3. 只删与保留项**直接**重复的条目（聚类可能 A~C、C~B 但 A、B 无关，宁可少删不误删）

**写入查重的最终判据（2026-12-15，详见 `references/vector-similarity-dedup-thresholds.md` 第 8 节）**：
向量 ≥0.92 **且** `isCoveredBy`（日期/多段版本号不冲突 + 新内容 token 80% 以上被旧记忆覆盖）才丢弃新记忆。
候选必须排除 `invalidAt > 0` 的行：失效行仍在表里，不过滤时 `add()` 会返回一个已作废的 id，新事实直接不落库。
存量清理只按簇人工判读（纯复述 / 互补细节 / 进度快照 / 垃圾），绝不按相似度批量删。

### 9. 会话摘要层（已于 2026-12-15 整体删除）

**现状（2026-12-21 已清理）**：大哥确认不要这个功能，`MemorySystem` 里从未有 `generateSessionSummary`；已删 `hooks.on_session_end` 注册 + `hermes-session-summary.{sh,mjs}` + allowlist 条目。以下为历史记录。

（原文）**现状**：大哥确认不要这个功能，`MemorySystem` 里从未有 `generateSessionSummary`。**但清理时要把调用方一起删干净**：`~/.openclaw/workspace/hooks/save-fragment/hermes-session-summary.{sh,mjs}` 仍在，`~/.hermes/config.yaml` 的 `hooks.on_session_end` 也还挂着它 → 每次 Hermes 会话结束（消息数 >3）都空跑一次并打 `[HM] ✗ 摘要生成失败: ms.generateSessionSummary is not a function`。清理要两边一起动（config 里的 hook 注册 + 两个脚本），只 grep `src/` 看不到。下面的历史记录保留，因为「不要 close 全局单例」这条教训对任何共用 `getMemorySystem()` 的代码都成立。

**历史现象**：hook 错误日志 `~/.openclaw/logs/memory-hook.err.log` 里 50 次
`[SessionSummaryStore] add failed: Error: Not connected`，`session_summaries` 只有 31 条 vs 185 个 session。

**根因**：`~/.openclaw/workspace/hooks/save-fragment/handler.js` 生成摘要后调了 `await ms.close()`。
`getMemorySystem()` 返的是**全局单例**，`close()` 把 `db.conn` 置空 → 之后每次摘要写入都抛 Not connected。
每重启一次 hook 只能成功写 1 条摘要（重启后第一条成功，之后全失败）。

**修法（两处，都要）**：
1. hook 侧删掉 `ms.close()`（常驻进程不关共享单例）
2. 记忆系统侧加 `LanceDBClient.ensureConnected()` —— `conn` 为空时自动 `connect() + init()`，带并发互斥。所有 `getXxxTable()` / `openTable()` 都走这条路径，以后任何误用 close 都不会连锁搞死进程

验证：`node scripts/test-reconnect.js`（close 后再访问 → 自动重连成功，数据一致）。

**排查入口**：这个文件叫 `.err.log` 但 stdout 也写在里面，看摘要是否成功就 grep `Session 摘要生成` 和 `add failed`。

### 直连 LanceDB 的 API 与库路径陷阱
- `data/` 下的 `refined_memory.lance` 等是 5-6 月遗留的废弃空壳（各几十 KB），当前真数据全在 `data/raw_fragments_db.lance/<表>.lance`；`connect()` 到空壳**不报错、只回 0 行**，能白排查半天。查数据一律连 `raw_fragments_db.lance`。
- ⚠️ 项目路径是 `~/Project/memory-system`，不存在 `~/memory-system`。凭记忆拼路径先 `ls` 验证。
- ⚠️ LanceDB 0.10 没有 `open()` 导出（写了会 `open is not a function`），直连用 `const { connect } = require('@lancedb/lancedb')`。读 API 是 `openTable(...).query().select([...]).toArray()`（没有 `toData()`）；`select` 列名写错报 `LanceError: Column X does not exist`，先 `query().limit(1).toArray()` 看真实列名。
- **要用 Python 直连读库时，脚本写成文件再用系统 `python3` 跑**：`lancedb` 装在系统 Python 里，Hermes 的 execute_code 沙箱解释器没有它（`ModuleNotFoundError: No module named 'lancedb'`）→ `write_file` 脚本后 `terminal("python3 <脚本>")`。取结果一律 `search().where(...).limit(n).to_list()`（或 `.to_arrow()`），**不要 `to_pandas()`**：机器上没装 pandas，会在最后一步抛 `ModuleNotFoundError`，前面全白跑。
- **`memory_search` 只回一行截断摘要，要全文就回 L4 查**：问题涉及以前某次结论的细节时，摘要不够，按关键词 `content LIKE '%...%'` 直查 `raw_fragments` 拿完整原文（本次就是这样从碎片里捞出完整评估对照表）。

## LLM 调用点地图（「某模型用在哪 / 为啥总常驻」照这条查，别凭日志印象）

记忆系统**只有一条 LLM 通道**：`OpenClawLLM`（`src/dreaming/llm.ts`）只从项目根 `.env` 读 `LLM_API_KEY/LLM_BASE_URL/LLM_MODEL`（`dotenv override:true`，三者缺一直接 throw），主模型现为云端 `agnes-3.0-flash`；另可配 `FALLBACK_LLM_BASE_URL/MODEL/API_KEY` 作兜底（现为本机 oMLX `28789` + `Qwen3.5-4B-MLX-4bit`），主模型 429/5xx/网络错误重试耗尽后自动切过去（429 会先退避重试，最多等 ~30s 才回退）。换模型只改这个 `.env`，**改完要重启 gateway**（进程启动时已读进内存）。选型与对照实验方法见 `references/llm-model-selection-and-fallback.md`。调用点三处，**别说成「4B 只在凌晨 Dream Loop 用」**：

| 调用点 | 代码 | 触发 | 量级 |
|---|---|---|---|
| 碎片入库摘要（`l4_summarize`） | `src/system.ts` add 路径：先 `llmClient.complete()` 摘要，再 `embedding.embed()` 向量化 | 每条碎片写入（≈每次对话） | 主力 |
| Dream Loop | `src/dreaming/dreamloop.ts`（summarize / consolidate / skill-extractor） | 每天 03:00 | 每次几回 |
| L4→L2 晋级摘要 | `src/system.ts` `promoteFragmentFromLayer4` | 检索命中 L4 碎片 | 随检索量 |

**关键账**：碎片入库 = **1 次 LLM 摘要 + 1 次 bge-m3 向量**。所以主模型白天一直在被调（4B 当主时实测一天 ~83 次，03 时只占 5 次，11 时单小时 18 次），bge-m3 常驻同理。被问「模型为什么总占内存」，答「白天在处理每条碎片的摘要」，不是泄漏、不是只在 Dream Loop 上班。

**证据命令**（大哥要「有证据再说」时照抄，别口说）：
```bash
# 各模型 loaded / estimated_size / last_access（last_access 可能为 None，别据此下结论）
curl -s http://127.0.0.1:28789/admin/api/models
# 真实调用量（按小时）+ 抽样看请求体（server.log 是 TRACE 级）
grep -E "Incoming POST /v1/(chat/)?completions" ~/.omlx/logs/server.log | grep -oE "^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}" | sort | uniq -c
grep "Incoming POST /v1/chat/completions" ~/.omlx/logs/server.log | tail -3 | cut -c1-200
```

**大强的对话模型不是 4B**：`~/.openclaw/openclaw.json` 的 `agents.defaults.model.primary = agnes/agnes-3.0-flash`（云端，fallback deepseek-flash），本地 4B 只服务记忆系统。回答「谁在用什么模型」之前先 grep 配置，凭印象说「4B 是大强的聊天大脑」会被打回。

**提示词全景**：8 条 LLM 提示词（summarize / merge / contradiction / scoreBatch / supersede / summarizeAbstract / l4_summarize / intent_analysis）的位置、用途与设计口径（编号配对、时间序编号、合并字段口径等）见 `references/llm-prompts.md`。修剪是纯规则不调 LLM。

## 快速体检（health audit 配方，按序）

判断"系统还活着没"，四步（都在 `~/Project/memory-system`，依赖 oMLX/gateway 服务）：

1. **三个服务活着**：`lsof -nP -iTCP:28789 -sTCP:LISTEN`（oMLX embedding）+ `lsof -nP -iTCP:18789 -sTCP:LISTEN`（OpenClaw gateway）+ `ps aux | grep "handler.js" | grep -v grep`（save-fragment hook）。全活才谈得上系统正常。
2. **今天 Dream Loop 跑了没**：`ls -t data/dream_events_*.csv | head -1` 看今天日期那份，`tail` 里有 `process_start`…`process_end ... exit code 0`。
3. **碎片断流没**：按 `agent` 分组取最新 `timestamp` 分别判断（碎片是双通道，见「碎片写入双钩子对照」）——某 agent 的碎片停在它最后一次对话是**正常的**；断流 = 相对该 agent 最后一次真实对话的间隔异常，别拿「几分钟内」硬套。直连库读用 `const { connect } = require('@lancedb/lancedb')`（0.10 没有 `open()`），完整脚本见下方「直连 LanceDB 的 API 与库路径陷阱」。
4. **残留/垃圾（直接查库，旧清理脚本已删）**：
   - `fragment_signals` 孤儿：`fragmentId` 不在 `raw_fragments` 里的行数（2026-12-22 清过 12701 条孤儿，剩 342 条；删法见 `references/` 或按 `fragmentId IN (...)` 分批 `table.delete()`）
   - L2/L3 垃圾记忆（UUID 标题壳等）：临时取回 `git show 942b0fd^:scripts/cleanup-junk.js` 跑一遍（只报告）
   - 零向量行数：三张表读 `embedding` 列数全 0 的行（2026-12-22 实测 L2 0 条）

**raw_fragments 真实列**：`id, content, embedding, sessionId, from, timestamp, tags, is_dreamed, is_failed, agent, is_expired, dream_attempts, dream_retry_after`。
`dream_attempts/dream_retry_after` 是失败重试字段：`markFailed` 只累计次数并设冷却（1、2、4、8 天，第 5 次才 `is_failed=true`），`markDreamed/resetDreamTags` 清零，`getUndreamed` 只取冷却已过的碎片；`system.ts` 路 B 晋级也要看冷却期。
时间字段叫 **`timestamp`**（不是 `created_at`）。`from` = 消息角色（user/assistant/healthcheck/test）；`agent` = 来源（`openclaw`=大强 / `hermes`=强子）。healthcheck/test 两类来源长期不动属正常（早停），不代表断流 —— 判断流只看 user/assistant 的最新 `timestamp`。

## 验证刚入库碎片（"大强刚才说/干的啥正常入库了没"）

路由：「查大强记忆 / 我刚才给他说了啥 / 刚入库碎片正不正常」→ 直查 L4 `raw_fragments`。两个错误方向：
- 翻 OpenClaw 会话 SQLite（`transcript_events`）：那是原始对话记录，只能证明「它回话了」，不能证明「入库了」；
- 走 memory_search / ov search 语义检索：旧条目常占前几名，证明不了「刚才」的碎片在不在。

判据（查询写法见 `references/querying-by-agent.md`「验证刚入库碎片」节）：
1. 目标 `agent` 取最新 2 条碎片，`Number(timestamp)` 降序排；
2. 时间戳距对话几分钟内，USER / ASSISTANT 成对；
3. `is_dreamed=false, is_failed=false` 属正常（刚入库还没做梦）；
4. 最新碎片停在上次升级/重启那一刻 = hook 断流，转「快速体检」+「碎片写入双钩子对照」。

## 定时触发真相（2026-10-24 核实）

- Dream Loop **实际由大强的定时会话触发**：每天 03:00 有 openclaw session 执行 `node dist/cron-dream.js`，`data/dream_events_YYYYMMDD.csv` 每天都有 `process_start` 记录（实测 10/20–10/24 全部准点）。该 cron job 存在 `~/.openclaw/state/openclaw.sqlite` 的 `cron_jobs` 表（`job_json`：`name=记忆系统做梦整理`、`schedule.expr=0 3 * * *`、`tz=Asia/Shanghai`、`payload.kind=command`）；`~/.openclaw/cron/jobs.json` 只剩 `.migrated`/`.bak`，别翻它找 job。
- `~/Library/LaunchAgents/com.daqiang.memory-dream.plist` 是**死配置**：ProgramArguments 指向 `~/.npm-global/bin/node`，该路径不存在（`.npm-global/bin/` 下只有 bun/pnpm/openclaw 等），launchd 记录 `runs = 1, last exit code = 78: EX_CONFIG`。已于 2026-10-24 改名为 `.plist.bak.deadref` 并 `launchctl bootout`。
- **排查口诀**：判断 dream 有没有跑，看 `data/dream_events_YYYYMMDD.csv`，不要看 `data/cron.log`（8/16 之后就不写了）或 launchctl 状态。

## 运维与诊断 (Operations & Diagnostics)

> Absorbed from `daqiang-memory` (archived 2026-08-11)

### 系统概览

| 组件 | 路径 | 说明 |
|------|------|------|
| 核心代码 | `~/Project/memory-system/` | TypeScript 项目，编译到 `dist/` |
| 写入通道（OpenClaw） | `~/.openclaw/workspace/hooks/save-fragment/handler.js` | **直接 `require('<项目>/dist/index.js')` 写碎片**，不经任何 skill |
| 读写通道（Hermes） | `~/.hermes/plugins/daqiang/` | 自定义 memory provider 插件，通过 `node bin/ov.js` CLI 读写 |
| 数据存储 | `~/Project/memory-system/data/raw_fragments_db.lance` | **整个库的根目录**（不是只有碎片表）+ `DREAM_MEMORY.md` |

### ⚠️ 两边接入方式不同，一边坏 ≠ 两边都坏

这是排查时最容易误判的地方，**先分清问的是哪个调用方**：

| | 走什么 | 坏了的表现 |
|---|---|---|
| 大强（OpenClaw） | hook 直接 `require(dist/index.js)`，不经过 skill | hook 日志报 `load memory-system` 失败 |
| 我（Hermes） | `memory.provider` 插件 → 子进程跑 `bin/ov.js` | 报「已配置内存提供程序 X，但该程序未安装」 |

**判据**：`~/.openclaw/workspace/skills/daqiang-memory/` 这个 skill 目录**本来就不该存在**
（早已归档，见本文 CLI 小节），它不在**不影响写大强**。所以：

- 看到 skill 目录没了 → 不要宣布「大强的记忆也坏了」，先 `grep MEMORY_SYSTEM_ROOT handler.js` 看 hook 还在不在
- 看到 Hermes 插件没了 → 只影响我这边读，核心数据和 Dream Loop 照常跑

**交叉验证数据还活着的最硬证据**：`DREAM_MEMORY.md` 的 mtime 是否在近几分钟内。
它在更新 = 写入通道在跑，事故范围就只在读取侧。

### 碎片写入双钩子对照（2026-10-26 实测健康）

> ⚠️ 先分清「写 L4」和「写 L2」：OpenClaw 的 hook 写 L4 碎片；Hermes 的 daqiang 插件 `sync_turn` 走 `ov add`，写的是 **L2 记忆**（原始对话轮次，绕过做梦）。L4 里 `agent=hermes` 的碎片由另一条路径产生，不是这个插件。细节见 `references/audit-2026-12-fixes.md` 的「Hermes 插件」节。

**采集通路全清单（提任何采集/过滤方案前先逐条核对，少算一条就会重复写入或白造新通路）**：

| # | 通路 | 入口 | 去向 |
|---|---|---|---|
| 1 | OpenClaw 对话 | `save-fragment/handler.js`（LaunchAgent `com.xu.memory-hook`） | L4 |
| 2 | Hermes 对话（L4） | `~/.hermes/config.yaml` 的 `hooks:` → `post_llm_call: hermes-post-llm-call.sh`（每轮；`hermes-seen/` 按 session+turn 去重） | L4 |
| 2b | ~~Hermes 会话摘要~~ | ~~`hooks.on_session_end: hermes-session-summary.sh`~~：**已废**（调已删的 `generateSessionSummary`，每次 session 结束报错），但 config 里还挂着，不算采集通路 | — |
| 3 | ~~Hermes 对话（L2）~~ | ~~daqiang 插件 `sync_turn` → `ov add`~~ | **已移除：插件只读不写，L2 只能由做梦产生** |
| 4 | 显式记忆 | `ov add` / 插件 `memory_add` 工具（大哥明确说「记住」时才用） | L2（合法） |

核对命令：`grep -n "hooks:" -A 10 ~/.hermes/config.yaml` + `ls ~/.openclaw/workspace/hooks/save-fragment/`（除 handler.js 还有 hermes-*.sh/.mjs）+ `grep -n "_run_cli(\[" ~/.hermes/plugins/daqiang/__init__.py`。

**过滤规则只有一份实现**：`save-fragment/filters.js`（心跳、后台任务通知、NO_REPLY、超长垃圾），`handler.js` 与 `hermes-post-llm-call.mjs` 都 require 它。新规则加在这里，别在两边各抄一份（两边不一致时会一边放过、一边误杀）。判定按**单条消息**做，不要按整轮（assistant 是 NO_REPLY 时 user 那半仍要存）。已定的判定口径：
- 心跳/NO_REPLY 只丢「整条就是它」的消息：`/^\s*\[?HEARTBEAT(?:_OK)?\]?\s*$/i` 精确匹配。用 `includes('HEARTBEAT_OK')` 或 `/HEARTBEAT/i` 会把正文提到心跳的正常回答整条丢掉（讨论心跳本身时必中招）。
- 超长垃圾（base64、data URL、压成一行的 JSON）没有断词，会出现几千上万字符的连续 token：按「最长空白分隔 token > 3000」判定才真拦得住。旧规则「>5000 且无中文且无 3 个连续字母」对 base64/JSON 恒为假，等于没过滤。
- 同一批消息里 `role + trim(content)` 重复的只存一次（重试、aborted run 会把同一段话再写一遍）。
- 系统注入的后台任务进度通知（`[Background process …]`、`[IMPORTANT: Background process results …]`）不是人说的话，按前缀过滤，否则做梦会把进度通知提炼成记忆。

**查「这条碎片是谁写的」别用 lsof**：写入方多是短命子进程（shell hook 每轮 fork 一个 node，写完即关），`lsof -p <gateway>` 和 `lsof +D <库目录>` 通常什么都看不到。可靠做法：查最新几条的 `sessionId`/`from`/id 前缀与时间，再 `grep -rln` 采集脚本目录和插件目录对号。

两条独立钩子喂给同一个底层写入函数，各存各的 agent：

| 实例 | 触发机制 | 存成 | 实测最新（10-26） |
|---|---|---|---|
| 大强 OpenClaw | session → `save-fragment/handler.js` 读 SQLite | `agent=openclaw`（~1336 条） | 2 小时前 |
| 强子 Hermes | `hermes-post-llm-call.sh/.mjs` 钩子（每轮 fork）→ 直接 `require('<项目>/dist/index.js')` 的 `saveFragment` | `agent=hermes` | 每轮 |

- **不要以为两个钩子共享同一个进程**：OpenClaw 的 `handler.js` 是常驻轮询进程，Hermes 的 `.mjs` 是每轮新起的短命子进程，各自独立写库。`handler.js` 崩了只停大强那边；Hermes 那边要靠 `hooks:` 配置和 `logs/hermes-post-llm-call.log` 判断（日志末尾的「跳过(...)」就是当前过滤规则在生效）。共同风险是同时写同一张 LanceDB 表，写入失败要重试而不是静默丢。
- **判活硬指标**：`raw_fragments` 按 `agent` 分组看最新 timestamp，**相对该 agent 最后一次真实对话**判断 —— openclaw：大强可能白天没对话，几小时前属正常；hermes：强子实时对话时应是"刚"，但若期间没跟强子聊过，停在上次对话时刻也正常（别把"hermes 碎片 N 小时前"直接判成断流，先确认那个 agent 是否真的对话过）。用 `fr.query().select(["agent","timestamp"]).toArray()`（LanceDB 0.10 API，`created_at` 列不存在，时间戳列名是 `timestamp`）。
- **agent 取值**：`openclaw`(大强) / `hermes`(强子) / `daqiang`(早期旧名,仅2条) / `unknown`(约53条)。`from` 字段是 user/assistant/healthcheck/test（角色,非 agent）。

### 路径陷阱清理（2026-10-26 已做）

`data/` 下曾散落 4 个**废壳** `.lance`（`refined_memory`/`archived_memory`/`events`/`fragment_signals`，各 ~80K 空骨架；真数据在 `raw_fragments_db.lance/` 内同名表，MB 级）。连错到废壳**不报错、只回 0 行**，能白排查半天。已删（备份在 `backups/.orphan-lance-backup-*.tar.gz`）。现在 `data/` 只剩 `raw_fragments_db.lance` 一个库目录，查数据只连它。

想回答「大强今天干了什么 / 哪些是它记的」：看 `references/querying-by-agent.md`
（agent 取值 `openclaw`=大强、`hermes`=强子；BigInt 毫秒时间戳；
`refined_memory` 没有 agent 字段、无法归因）。

### 集成检查清单

「跟大强记忆有关的代码都有哪些 / 有没有未提交改动」→ 完整组件清单与核对命令见 `references/integration-paths-status.md`。要点：**受 git 管理的是两处**——`~/Project/memory-system`（main，无 remote）和 `~/.openclaw/workspace/hooks/save-fragment`（独立仓库，含未跟踪的 `.bak-*`）；Hermes 插件（`~/.hermes/plugins/daqiang/`）、skill、`~/.hermes/memory-eval/` 不在 git 下。`~/.hermes/hermes-agent/plugins/memory/daqiang/` 是旧错误路径，不存在。

```bash
# 核心代码完整性
git -C ~/Project/memory-system status --short
git -C ~/Project/memory-system log --oneline -5
wc -l ~/Project/memory-system/src/**/*.ts
cd ~/Project/memory-system && npx tsc --noEmit

# hook 仓库（代码本体）
git -C ~/.openclaw/workspace/hooks/save-fragment status --short

# 接入点核对
grep -n -A10 '^hooks:' ~/.hermes/config.yaml             # Hermes 的两个 hook
ls ~/.hermes/plugins/daqiang/ ~/.openclaw/workspace/hooks/save-fragment/
grep -n 'save-fragment' ~/.openclaw/openclaw.json       # hook 开关
```

### 常见问题

| 问题 | 排查方向 |
|------|----------|
| Dream Loop 失败 | 检查 `cron.error.log` — LLM API 超时或配额耗尽 |
| 检索不返回结果 | 检查 `DREAM_MEMORY.md` 是否有内容，LanceDB 文件是否有数据 |
| 碎片积累过多 | 检查 `pruner.ts` 配置，确认 Dream Loop 正常运行 |
### OpenClaw Gateway 状态检查

**说「重启网关」时必须指明是哪一个**：OpenClaw（大强，18789）还是 Hermes（强子，8642）。注意 hook 不在网关进程里：它是独立 LaunchAgent `com.xu.memory-hook`，改了 `handler.js` 要单独 `launchctl kickstart -k gui/$(id -u)/com.xu.memory-hook`；只重建 `dist` 时 `ov` 和 `cron-dream` 每次新进程自动生效，不用重启任何东西。**改 daqiang 插件（`~/.hermes/plugins/daqiang/__init__.py`，Python、加载在 Hermes 网关进程内）必须 `hermes gateway restart` 才生效；改 `hermes-post-llm-call.mjs` 不用重启（每轮 fork 新进程）。**重启网关后 `launchctl list` 第三列显示 `-15` 是旧进程被 SIGTERM 的退出码，不是故障，看 PID 和端口即可。

#### 健康检查
```bash
# Health API
curl -s http://localhost:18789/health
# 返回: {"ok":true,"status":"live"}

# 控制界面
open http://localhost:18789/
```

#### ⚠️ 消息队列超时限制
- **超时阈值**: 300秒（5分钟）
- **触发日志**: `per-chat task exceeded 300000ms cap (key=feishu:main:oc_xxx); evicting from queue`
- **影响**: 长任务超时后，后续同会话消息会被踢出队列，可能导致任务中断

#### 进程检查清单
| 组件 | 命令 | 说明 |
|------|------|------|
| Gateway | `ps aux \| grep "openclaw/dist/index.js"` | 主进程 |
| Hook | `ps aux \| grep "handler.js"` | 碎片保存 |
| 浏览器 | `ps aux \| grep "node -e"` | 自动化任务 |

见 `references/openclaw-gateway-status.md` 获取完整诊断命令。

See `references/toluna-registration-behavior.md` for Toluna website quirks (language redirect, login detection).
