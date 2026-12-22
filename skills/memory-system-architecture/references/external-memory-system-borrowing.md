# 借鉴外部记忆系统：遗忘与激活模型

评估一个开源记忆系统（MemoryBear、Mem0、Zep、OpenViking 等）能不能被大强记忆系统借鉴时，用这份清单。原则：只借轻量、单机可跑、能落在 LanceDB + TS 里的机制；不搬基础设施。

## 先定位真实现，别读 README

按这个顺序下钻：

1. `grep -rn "forget\|decay\|activation\|prune" --include=*.py` 找模块名，通常分三层：API service（只做参数/分页）→ repository（查询/公式）→ engine（数学）。**公式几乎总在第三层**，service 层读起来像算法其实只是壳。
2. 数据模型/schema 定义（`packages/*-schema`、`models/`）看它到底给每个节点存了哪些字段：`activation_value`、`access_history`、`last_access_time`、`access_count`、`importance_score`、`is_permanent`、`delete_at`、`valid_at/invalid_at`。字段清单就是它的能力边界。
3. prompt 模板目录（`prompt/`、`*_assets/`、`*.jinja2`）看它用 LLM 干了什么、干了几次。

## 值得借的机制

### 1. ACT-R 激活值（替代拍脑袋的降级规则）

```
BLA  = Σ(I · t_k^(-d))              # 基础激活：频率 + 新近性 + 重要度
R(i) = offset + (1-offset)·exp(-λ·t / BLA)
```

- `t_k` 第 k 次访问距今（天），`d` 衰减常数默认 0.5，`I` 重要度 0~1，`λ` = lambda_time/lambda_mem
- 每节点持久化 `access_history[]`（修剪：留最近 50%，老记录均匀抽样，上限 ~100 条）
- 访问即更新（原子操作），激活值同时参与检索排序和淘汰决策
- 比「score ≤ N + 超 X 天 + Y 天没搜到」这种多条件硬规则更平滑，也不容易一刀切误杀

### 2. 遗忘 = 合并成摘要，不是删除

低激活的「陈述 + 实体」对先用 LLM 合成一条摘要记忆，**继承两者较高的激活值和重要度**，保留原 id 做溯源，再删原节点。配套两张表：

- 遗忘审计：`content / reason / recoverable / delete_at / is_recovered / operator`
- 周期统计：`merged_count / failed_count / average_activation_value / low_activation_nodes / duration`

对应到咱们：L2 降级到 L3 现在是「搬过去」，可以升级成「先合并再搬」，并且留一条可恢复的审计记录。

### 3. 配额驱动而非定时屠杀

只有活跃条数超过上限才触发，目标降到 `limit·(1-fraction)`（最低 50）。默认阈值 `forgetting_threshold=0.3`、`min_days_since_access=30`、单批 100、间隔 24h。

### 4. 永久记忆 + 配额（性价比最高）

`is_permanent` 的条目永不进入遗忘候选，配额约为总上限的 10%，用户可手动钉住/取消。落地成本小，收益直接。

大强已落地：`isPermanent` 布尔标记（pin/unpin），但不做 10% 配额——直接豁免 pruning / 容量治理 / TTL，数量靠人工把控。钉住口径见 SKILL.md「永久记忆（pin）的使用口径」。

### 5. 每轮「剪枝 + 规整」prompt

对 assistant 回复压成「检索友好的一句话 hint + 动作类型枚举」（suggestion/warning/question/comfort/…）；对用户消息只在两种情况下处理：含上传文件摘要、或长粘贴外部内容里夹着真实请求，输出规整文本 + **实体锚点**。

这正对咱们的两个老毛病：L2 出现「用户请求 X」空壳、摘要主动丢弃闲聊。要点是「保留可回答的问句槽位」，不是「询问了用户什么」。

大强已落地：`summarize` prompt 已按这套改写（助手回复压成一句话 hint + 动作类型写进 tags；用户消息只留「带附件」「长粘贴里夹真实请求」两种）。改 prompt 时别把这段删掉。

### 6. 冲突检测 → 解决（TIME / FACT / HYBRID）

检测侧查：时间逻辑（结束早于开始、生日多值、先后约束）、属性互斥（喜欢↔不喜欢）、身份冲突（同一实体不同类型）；解决侧按类型分组，输出「保留哪条、更新哪条」，顺带做隐私脱敏（保留前三位后四位）。开关化：`memory_verify`、`quality_assessment`、`baseline=TIME|FACT|HYBRID`。

### 7. 时间有效期

陈述上存 `valid_at` / `invalid_at`，新事实让旧事实失效，而不是并存两条矛盾记忆。

**大强已落地**：L2 加 `validAt` / `invalidAt` 两个 Int64 列（0 = 有效），迁移照旧走 `addColumns`。失效的记忆：向量检索和 FTS 都不再召回、不进 L1 热缓存，宽限 7 天后由做梦归档到 L3（内容不丢）；手动操作用 `ov invalidate/validate/invalidated`。

**判定「旧事实被取代」这一步最容易误杀，护栏是必需的**：
- 候选只能是「事实」：`USER:`/`ASSISTANT:` 开头的对话流水账不参与（它们不是事实）
- 旧记忆至少 3 天：当天刚写进去就被判失效几乎必是误判
- 配对相似度门槛 0.85：0.80 会把不同话题硬配成一对
- 只有 LLM 明确给 `superseded` 才失效；`complement`（补充）/ `conflict`（分不清对错）一律保留
- 必须写出被推翻的 `attribute` + `old_value` + `new_value`，缺一不标：写不出具体属性说明模型自己也不确定
- 单轮最多失效 `maxInvalidations`（默认 5）条，防批量误判

本地 4B 模型做这个判断时，实测一轮 6 条失效里 3 条是误杀——没护栏就别开自动失效。失效是可逆的，误杀先复查再 `validate` 回来。

**做梦用哪个模型（10 组带标准答案的配对实测，temperature 0）**：
- `Qwen3.5-4B-MLX-4bit`（线上在用）：二元判断 8/10，两处错都是「不该失效却标了」→ 系统性过度失效
- `DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic-4bit`：3 次尝试（1600/4000 tokens、加「只输出 JSON」）全都没交出 JSON，只自言自语 → 这步不能用它，别以为参数大就更好
- `agnes-3.0-flash`（云端）：9/10，4 秒；唯一错在「LanceDB vs PostgreSQL」这类新旧互斥分不清的题
- 换模型改 `~/Project/memory-system/.env` 的 `LLM_BASE_URL` / `LLM_MODEL` / `LLM_API_KEY`（不是 memory-config.json，后者只管检索参数）；Agnes 免费档 2-3 RPM，整轮做梦会被 429 拖长

### 8. 分级实体去重

名称/类型模糊相似度先筛（严格档约 0.8、整体约 0.82、未知类型名称约 0.92），**只有边界样本才调 LLM** 做去重或消歧。别把每条都送模型。

## 不搬的

- 多中间件栈（Neo4j + Elasticsearch + Postgres + Redis + Celery 多队列）——16GB Mac mini 装不下，也没必要
- 图算法插件（GDS eigenvector centrality）：概念可借，实现要换成廉价代理（同实体/标签被多少条记忆引用）
- 情绪/多模态情感引擎、GraphRAG scene community、SaaS 配额与租户层

## 什么时候才值得动手（ROI 门槛）

先把当前库状态量出来再决定做不做，别照清单全上：

| 机制 | 触发条件（满足才做） |
|---|---|
| ACT-R 激活值 / 合并摘要 / 审计表 | L2 接近 `DREAM_L2_MAX_COUNT`（默认 2000），或 L3 有可观存量 |
| 分级实体去重 | 已有实体层（现在只有 profiles 画像，等于从零建图） |
| 冲突分类 TIME/FACT/HYBRID | supersede 护栏复查后误杀率仍偏高 |

为什么：遗忘类机制只有在真的发生遗忘时才有收益。L2 没撞上限、L3 是空表时做了也看不出差别，
还要多花 LLM 调用（每条被遗忘的记忆合并摘要 = 再加 1 次调用；本机 16GB，做梦本身已是每批 5-6 次）。
判断前用实数：L2 行数 vs 上限、L3 行数、单轮做梦的 `llm_call` 条数（看 `data/dream_events_*.csv`）。

## 暂缓项（2026-12-15 定案，到量后再评估）

当时状态：L2 1896 条（上限 2000）、L3 0 条，遗忘链路基本空转；
做梦已是 LLM 密集（26 碎片 = 6 次调用），合并摘要每条要靠多加一次调用；
系统里根本没有实体层。所以这三项**现在 ROI 不大**，暂缓：

1. ACT-R 激活值（需要 `access_history` 列 + 公式 + 接入排序）
2. 遗忘 = 合并成摘要 + 审计表（已有 reason/originalScore，缺 recoverable/delete_at/周期统计）
3. 分级实体去重（需要先建实体层）

**触发条件**：L2 ≥ 1800（90%）或 L3 ≥ 300 时重新评估。
看门狗已挂：cron `f8548ab08b32`「L2 容量提醒」每天 9:00 跑 `~/.hermes/scripts/l2-capacity-reminder.sh`
（no_agent，按档位 1800/1900/1975 与 L3 300/1000 去重，只在跨档时发一条飞书消息）。
到点提醒后先重算投入产出（L2 压力、L3 量、做梦调用次数），再决定做哪项。

## 审查时的两个硬检查

1. **宣称的机制是否真的接上了**：算出一个漂亮的分数却在下一行乘 0（`0.0 * g + 1.0 * t`）是常见半成品。检查最终参与排序/删除的表达式，而不是中间变量。
2. **每轮 LLM 调用次数**：这类系统常在每轮做剪枝 + 抽取 + 摘要 + 反省。咱们白天每条碎片已经有 1 次摘要 + 1 次向量，加层前先数调用点，否则 4B 模型会被压垮。

## 它的跑分怎么看待

记忆类 benchmark（LongMemEval、LoCoMo）要看分母：如果它评测的是「对抗性问题子集」而基线覆盖全部问题，整体分数不可直接横向比较。README 自己写了这类差异时，照实转述，别当结论推销。
