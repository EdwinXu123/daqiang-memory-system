# 「记忆里查不到某件事」诊断手册

2026-10-25 实战确证。触发场景：大哥问「你查一下大强记忆，看看 X」，而 `ov.js search` 返回的 10 条里没有 X 本身。

## 先说结论

绝大多数情况**不是 bug，是设计**：`src/dreaming/prompts.ts` 的 `summarize` prompt 写明「过滤无实质信息的废话」，模型据此把讲笑话、闲聊、寒暄判为废话，不写进 L2/L3。原文仍在 L4 `raw_fragments`，只是检索管线默认不查 L4（主力不足 50% 时才兜底触发）。

**实测证据**：构造 32 条真实碎片（含目标那一对，24 assistant + 8 user）跑线上 prompt，产出 5 条记忆全部是技术讨论，笑话内容零保留，耗时 38.5 秒。

## 五步诊断

### 1. L4 有没有原文

原文通常一直在：

```js
import * as lancedb from '<repo>/node_modules/@lancedb/lancedb/dist/index.js';
const db = await lancedb.connect('<repo>/data/raw_fragments_db.lance'); // 整库根目录，9 张表都在里面
const t = await db.openTable('raw_fragments');
const rows = await t.query().where("content LIKE '%关键词%'").limit(50).toArray();
```

坑：
- **字段名必须带双引号**：``where(`"sessionId" = '${sid}'`)``。不带引号报 `No field named sessionid`。
- `timestamp` 是 **UTC 毫秒**（`Number(r.timestamp)`），`from` 是 `user` / `assistant`（是角色，不是对话来源）。
- `sourceFragments` 可能是 Arrow Vector，要 `typeof sf?.toArray === 'function' ? sf.toArray() : sf`。

### 2. L2/L3 有没有，以及是谁带进来的

```js
const t2 = await db.openTable('refined_memory');
const all = await t2.query().limit(5000).toArray();
```

用 `sourceFragments` 反查碎片 id，能确定这条记忆来自 USER 碎片还是 ASSISTANT 碎片。**这一步直接分清「摘要过滤」和「路 B 搬半句」两种病。**

实测：`用户请求讲笑话。` 的 `sourceFragments` 只有 USER 那条碎片；全表引用 ASSISTANT 碎片的记忆 0 条。

### 3. 看做梦压缩比

```bash
grep -oE "consolidate_[a-z]+.*input=[0-9]+ → output=[0-9]+" data/dream_events_YYYYMMDD.csv
```

常态是 **50 条碎片 → 1~5 条记忆**（损失 90~98%）。`dedup` 环节常见 10→3、6→1、5→1。压缩比异常低说明内容在这一层被吃掉。

### 4. 复现（唯一可靠的验证手段）

```js
import { DREAM_PROMPTS } from '<repo>/dist/dreaming/prompts.js';
const prompt = DREAM_PROMPTS.summarize.replace('{fragments}', batch.map(f =>
  `[${new Date(Number(f.timestamp)).toLocaleString('zh-CN',{hour12:false})}] [${f.from}] ${f.content}`
).join('\n---\n'));

await fetch('http://localhost:28789/v1/chat/completions', {
  method:'POST', headers:{'Content-Type':'application/json'},
  body: JSON.stringify({model:'Qwen3.5-4B-MLX-4bit', messages:[{role:'user',content:prompt}], max_tokens:2000, temperature:0.3})
});
```

32 条约 38 秒。**读代码得出的假设必须过这一关。**

### 5. 落到哪条通道

| 现象 | 结论 |
|---|---|
| L4 有原文，L2 没有，内容是闲聊 | 通道① 摘要主动过滤 |
| L2 出现「用户请求 X」/「用户询问 X」空壳 | 通道② 路 B 搬半句 |
| 摘要产出过含关键词的内容，之后消失 | 通道③ dedup |

## 三条丢失通道

1. **摘要主动过滤闲聊** — `prompts.ts` `summarize`「核心原则 3: 过滤无实质信息的废话和重复内容」。模型把讲笑话判为废话。

2. **路 B 单独搬半句** — `src/system.ts:512 promoteFragmentFromLayer4`。它在 `retrieve()` 里对 `reranked.filter(r => r.layer === 4)` 逐条处理。检索按相关性返回碎片，往往只命中 USER 那半句；单条摘要只能产出「用户请求讲笑话。」→ 写进 L2 并 `markDreamed`。**这是纯垃圾写入，还顺带把碎片标成已做梦，抢断 DreamLoop 的正式处理机会。**

3. **dedup 压缩** — `consolidate.ts:127`，`sim > 0.85` 判重、保留先出现的。统计上是最大压缩源，但**不能见 6→1 就归咎它**：实测笑话那 5 条的相似度只有 0.71~0.83，一条都够不着阈值。要算实际相似度再定罪。

## 时间与审计的坑

- **碎片 `timestamp` 是 UTC，`dream_events_*.csv` 是本地时间，差 8 小时。** 把 `2026-10-24T09:16:31.981Z` 当成「10-24 早上 9:16」会得出「批次时间对不上、碎片不在那批里」的相反结论（实际是前一天 17:16，完全在批次内）。本轮踩过，代价是两条错误结论。
- `.dream_checkpoint` 在 dream 正常结束后被清空，**没有「这批处理了哪些 id」的审计轨迹**。回溯只能靠 event CSV 的计数 + LanceDB 版本历史。
- `getUndreamed()` 是 `slice(0, limit)` **之后**才排序（`src/data/fragments.ts:164`），"最老 N 条"这个语义不成立。
- `markDreamed` 用 `values:{tags:['dreamed']}` 整体覆盖 tags，会丢掉原有标签。

## 改策略前的取舍（必须让大哥选）

- **A 放宽 prompt**：闲聊也进 L2。库会膨胀，技术记忆被闲聊稀释，检索变差。
- **B 不改摘要改检索**：让「昨天聊了什么」这类查询走 L4。不污染库，但要改检索管线（L4 目前只在兜底触发）。
- **C 留一行极简流水账**（推荐）：每段对话留一条「10-24 傍晚聊了飞书格式、讲了两个程序员笑话」，细节回 L4 捞。不膨胀又能记住聊过啥。

这是产品取舍不是 bug 修复。动手前明确大哥选哪个，别自作主张挑一个开干。

## 方法论教训

本轮为查「笑话为什么没进记忆」连续给出 4 个错误结论，全被实验推翻：

| 假设 | 怎么被推翻的 |
|---|---|
| prompt 语义错位导致问答不合并 | 拿原封 prompt 跑，模型输出 5 条，笑话完整 |
| dedup 0.85 阈值误杀 | 算实际向量相似度，0.71~0.83，一条没杀 |
| 碎片只有 USER 一条 | ASSISTANT 那条好好躺在库里，内容完整 |
| 那批 32 条不含笑话碎片 | 把 UTC 当本地时间，差 16 小时 |

最后靠「构造 32 条同构批次跑线上 prompt」一次定案。

**教训：在这个代码库里，读代码建立的因果链不可信。** `from` 的语义、`timestamp` 的时区、批次的实际组成、模型的实际行为，全都跟直觉不符。**先复现，再下结论；每换一个假设都要重新验证，不要拿上一个假设的结论当基础。**
