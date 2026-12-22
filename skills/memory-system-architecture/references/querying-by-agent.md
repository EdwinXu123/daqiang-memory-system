# 按 agent / 时间查碎片（谁记的、什么时候）

回答「大强今天干了什么」「哪些是它记的」这类问题时用。

## agent 字段取值（容易认错）

| 值 | 是谁 |
|---|---|
| `openclaw` | **大强** |
| `hermes` | 强子（Hermes） |
| `daqiang` | 早期测试数据，**不是大强** |

筛 `agent === 'daqiang'` 会得到 0 条，然后误报「大强今天没干活」。
筛 `openclaw` 才是它。

## 时间戳是 BigInt 毫秒

`raw_fragments.timestamp` 是 **BigInt** 毫秒。比较必须同类型：

```js
const START = 1792857600000n;            // 本地当天 00:00 的毫秒，BigInt 字面量
rows.filter(r => r.timestamp >= START)    // 写 1792857600000（无 n）会拿不到
```

- 存的是 UTC 毫秒；展示要标时区：`toLocaleString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'})`
- 转 Date 必须先 `Number(r.timestamp)`，直接 `new Date(178...n)` 会抛 TypeError
- 「今天」的起点按**本地时区**算，别用 `Date.now() - 86400000` 近似（差一天）
- 时区搞错的代价很大：把 `Z` 时间当本地会差 8-16 小时，整批数据看起来「不在批次里」

## 必须 select 字段，不要整表 toArray()

`raw_fragments` 每行带 1024 维 `embedding`。1.2 万行整表读会把几百 MB 拉进内存并卡住。

```js
const rows = await t.query()
  .select(['content','timestamp','agent','from','sessionId','tags'])
  .toArray();
```

## 只有 raw_fragments 有 agent

| 表 | 有 agent 字段？ |
|---|---|
| `raw_fragments`（L4） | ✅ |
| `refined_memory`（L2） | ❌ 分不清谁写的 |
| `session_summaries` | ❌ 同上 |

所以「今天新增了哪些长期记忆」**无法归因到某个 agent**——要如实说明这个限制，
别把混在一起的内容当成某个 agent 的。想精确归因只能加 `agent` 列（LanceDB 不支持
ALTER TABLE，得重建表）。

## 从 CLI 进去查

```bash
cd ~/Project/memory-system
node --input-type=module -e "import {connect} from '@lancedb/lancedb'; ..."
```

模块解析按脚本位置走：`-e` 内联必须在项目目录 `cd` 后跑；CJS 脚本（`require('@lancedb/lancedb')`）要放进项目目录里执行，放 scratch / 任意其他目录直接 MODULE_NOT_FOUND。

库根目录是 `data/raw_fragments_db.lance`（**整库**，9 张表都在里面），
不是只有碎片表。`data/*.lance` 那些散落的空壳连上去不报错但返回 0 行。

表清单：`raw_fragments` / `refined_memory` / `archived_memory` / `fragment_signals` /
`session_summaries` / `profiles` / `events` / `resources` / `skills`。

## 验证「刚入库」碎片（freshness check）

问「大强刚入库的碎片正不正常 / 我刚才给他说了啥」时：

1. `t.query().select(['content','timestamp','agent','from','sessionId','is_dreamed','is_failed']).toArray()` —— 不拉 `embedding`；
2. 按 `Number(timestamp)` 降序排 —— BigInt 混进比较函数或 `JSON.stringify(结果行)` 都会抛 `Cannot convert a BigInt value to a number`（打印前先把 timestamp 字段 String()）；
3. 看目标 agent 前 2 条：距对话几分钟内 + USER/ASSISTANT 成对 + `is_dreamed=false, is_failed=false` → 入库正常；
4. 要全文：`where("timestamp = <精确毫秒>")` 过滤再取该行，别拿查询结果 slice 截断交差；
5. 最新碎片停在上次升级/重启那一刻 → hook 断流，走下面「诊断信号」。

## 诊断信号：agent 在回话，但碎片不增长

判据：该 agent 在 `raw_fragments` 里的**最新一条时间** vs 现在。
停在上次升级/重启那一刻 → 写入通道（hook）没恢复，**不是 agent 坏了**。

交叉验证：它的 transcript 里仍有新消息（见 `openclaw-gateway-ops` 的
`references/transcript-recovery.md`）。有 transcript 无碎片 = hook 断，找 hook，别动模型和库。

## 汇报口径

列「今天干了什么」时**逐条列全**（时间 + 触发了什么 + 结果），不要拿一条代表整簇，
也不要因为某类内容是 cron 自动跑的就不算。用户要的是完整活动面。
