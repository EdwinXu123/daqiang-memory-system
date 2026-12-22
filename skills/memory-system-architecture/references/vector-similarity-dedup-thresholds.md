# 向量相似度去重：阈值实测、方案 B 实现、以及「自动清理会毁数据」的硬证据

> 2026-10-25 定案。适用于 L2 精炼记忆的跨批次重复治理。
> 结论先行：**相似度可以拿来「拦写入」，绝不能拿来「自动删存量」。**

## 1. 问题实测量

L2 `refined_memory` 920 条，用 embedding 两两算 cosine（阈值 0.92）聚类：

```
相似簇:    67 个
冗余条目:  179 条
占比:      19.5%
```

最严重的簇（阈值 0.96 下仍有 23 簇 / 89 条）：

| 簇大小 | 主题 |
|---|---|
| **40 条** | 飞书 Markdown 表格格式（同一件事反复记） |
| 13 条 | 出差（越南 / 深圳 / 桥头混在一起） |
| 13 条 | 出差目的地 |
| 11 条 | deepseek-harness 版本巡检（定时任务每天产一条） |
| 7 条 ×2 | LanceDB schema |

## 2. 为什么原有两道防线全漏

| 防线 | 代码位置 | 生效范围 | 抓得住 |
|---|---|---|---|
| `deduplicateMemories` | `consolidate.ts:127` | **仅单批次内部** | 同批内 cosine>0.85 |
| `isDuplicateContent` | `utils/content-normalize.ts` | 写入时 | 归一化后完全相同 / 一方是另一方子串(≥15字) |

「越南出差顺利」vs「大哥说越南出差很顺利」—— 文字不同、不在同一批，两道都拦不住。
跨批次的语义重复是**结构性无防护**。

## 3. 方案 B：写入前置语义查重（已落地 commit 12667ca）

### 实现要点

`src/data/memory-store.ts` 新增：

```ts
private async findSemanticDuplicate(
  embedding: number[],
  threshold: number
): Promise<{ id: string; sim: number } | null> {
  // 全库线性扫 cosine，取最高分；>= threshold 返回命中项
  // 注意：LanceDB 0.10.0 的 table.search(vec) 实测 _distance 恒为 0、不可信
  //      distanceType('cosine') 返回 NaN —— 所以自己算，别用它的检索分数
}
```

`add()` 里在 sanitize 之后、构造行之前调用：

```ts
const dedupEmbedding = options.embedding || [];
if (!options.skipSemanticDedup && dedupEmbedding.some(v => v !== 0)) {
  const dup = await this.findSemanticDuplicate(
    dedupEmbedding,
    options.semanticDedupThreshold ?? DEFAULT_SEMANTIC_DEDUP_THRESHOLD
  );
  if (dup) return dup.id;   // ← 关键：返回已有 id，保持 Promise<string>，调用方零改动
}
```

`src/data/memory.ts` 的 `AddMemoryOptions` 加两个可选字段：
- `skipSemanticDedup?: boolean`
- `semanticDedupThreshold?: number`

**必须传 `skipSemanticDedup: true` 的地方**：`system.ts:restoreFromLayer3()` ——
L3→L2 恢复是同一个 id 的搬移，不是新内容，否则会被归档里的自己拦掉、恢复失败。

### 性能

全库线性扫：920 条 × 1024 维 ≈ 94 万次乘加，约 5–10 ms。
一批 10 条 = 50–100 ms，可接受。L2 涨到 2000 条再加缓存不迟。

## 4. 阈值 0.92 的实测依据（bge-m3 1024 维，不是拍脑袋）

```
真重复对：
  越南出差很顺利      vs 大哥说越南出差很顺利      → 0.9717
  越南出差很顺利      vs 大哥报告：越南出差顺利。   → 0.9374
  飞书消息源码…       vs 飞书消息需使用源码模式…    → 0.9361
  飞书消息源码…       vs 飞书收到的消息显示为…      → 0.9270
  越南出差很顺利      vs 大哥的越南出差很顺利。     → 0.8598  ← 最低

不同事实对：
  越南出差很顺利      vs 上周去深圳出差见了客户      → 0.7734  ← 最高
  越南出差很顺利      vs 东莞桥头那家公司            → 0.6726
  LanceDB schema      vs 飞书消息源码                → 0.7170

同类不同实例：
  deepseek 巡检 10/10  vs  巡检 10/2                → 0.9109  ← 特意放过
```

**取 0.92 = 宁可漏杀不可误杀**：误杀会真丢信息，漏杀只是多一条冗余。
0.9109 那种「不同日期的同类记录」是有价值的历史，该改任务本身（让巡检任务
版本没变就不写记忆），不该靠查重拦。

### 2026-12-15 全量复核（1913 条有效 L2）

两两 cosine 实测分布：`0.85-0.90: 9433 对 / 0.90-0.92: 549 / 0.92-0.95: 75 / 0.95+: 14`。
用项目的 `isDuplicateContent` 判字面重复：89 对 ≥0.92 里**一对都没有**（大部分是同一事实的改写，属正常）。
但确认存在**不同事实**的高分反例：

| 相似度 | A | B |
|---|---|---|
| 0.980 | 8 月赴越南北宁省出差 | 去桥头新友公司出差开会 |
| 0.955 | deepseek-harness 10/11 巡检 | 10/12 巡检（不同版本） |
| 0.953 | 9/27 做梦日志 | 9/30 做梦日志 |

结论：**光调阈值解决不了**（0.98 的反例连 0.97 都拦不住）。如果要加强，只能在向量阈之外再加一道内容级校验（如 token/实体重合度），两关都过才判定重复；改之前先用这 89 对做回归集验证不会误杀真重复。

## 5. 🔴 致命陷阱：这套相似度绝不能自动删存量

### 实证：0.96 阈值 +「保留最长」生成的清理计划

**案例 A（7 条簇）**：

```
✓ 规则要留: [37字]  "memory system fully tested and normal"      ← 纯垃圾
✗ 规则要删: [13字]  "大哥上周去深圳出差见了客户"                  ← 真事实
✗ 规则要删: [13字]  "大哥上周赴深圳出差拜访客户"                  ← 同事实另一说法
✗ 规则要删: [10字]  "大哥说越南出差很顺利"                        ← 另一个真事实
✗ 规则要删: [9字]   "completed"                                  ← 垃圾
```

**案例 B（12 条簇）**：

```
✓ 规则要留: [109字] "2026年8月中旬，大哥将前往越南北宁省出差。；记忆系统已更新：raw_fragments 库存9条…"
✗ 规则要删: "我去桥头的新友公司出差，去开会"        ← 东莞桥头是另一件事
✗ 规则要删: "用户确认：是否要去东莞桥头那家公司出差？"
```

**两个根因**：
1. bge-m3 对中文短句相似度虚高 —— 不同事实也能过 0.96，阈值再提也分不开
2. 「保留最长」≠「保留最有价值」—— 最长那条常是拼接了多条碎片的混合体，或干脆是废话

### 正确姿势

| 场景 | 做法 |
|---|---|
| 增量写入 | 用阈值拦（0.92）。保守方向：误拦只是少写一条，下次还会重试 |
| 存量清理 | **只删「确定无信息」的形态**：`completed`、`continue modification`、`memory system fully tested and normal`、纯测试句、JSON 残留壳、`用户请求 X` 空壳 |
| 相似度聚类 | **只做标记，不自动删**。要删就输出候选清单交人逐组确认 |
| 任何删除前 | 一律备份到 `data/*_backup_YYYYMMDD.json` |

## 6. 可复用的扫描代码骨架

```js
import * as lancedb from '<项目>/node_modules/@lancedb/lancedb/dist/index.js';
const db = await lancedb.connect('<项目>/data/raw_fragments_db.lance');
const t = await db.openTable('refined_memory');
const all = await t.query().limit(5000).toArray();

// embedding 是 Arrow Vector，必须 toArray()
const V = all.map(r => {
  const e = r.embedding;
  return typeof e?.toArray === 'function' ? e.toArray() : (Array.isArray(e) ? e : null);
});
// 归一化后再点积 = cosine
for (const v of V) { if(!v) continue; let n=0; for(let k=0;k<v.length;k++) n+=v[k]*v[k];
  n=Math.sqrt(n); if(n>0) for(let k=0;k<v.length;k++) v[k]/=n; }

// 并查集聚类
const idx = all.map((_,i)=>i).filter(i=>V[i] && V[i].some(n=>n!==0));
const parent={}; idx.forEach(i=>parent[i]=i);
const find=i=>parent[i]===i?i:(parent[i]=find(parent[i]));
for (let a=0;a<idx.length;a++) for (let b=a+1;b<idx.length;b++) {
  let s=0; for(let k=0;k<1024;k++) s+=V[idx[a]][k]*V[idx[b]][k];
  if (s > 0.92) { const ra=find(idx[a]), rb=find(idx[b]); if(ra!==rb) parent[ra]=rb; }
}
```

**备份时的坑**：LanceDB 行里 `timestamp` / `createdAt` 是 BigInt，
`JSON.stringify` 直接抛 `TypeError: Do not know how to serialize a BigInt`。
备份前全部 `Number()` 转掉，`sourceFragments` 若是 Arrow Vector 要 `.toArray().map(String)`。

## 7. 定时任务型重复（单独处理，不要靠查重）

deepseek-harness 巡检每天产一条几乎相同的记忆（簇内相似度 0.9109）。
正确修法是让**任务本身**判断「版本没变就不写记忆」，而不是靠 0.92 阈值拦
—— 阈值一拦就会连版本真的变更了的那次一起丢掉。

## 8. 阈值不够用：必须加内容级第二道闸（2026-12-15 全库核验）

1913 条有效 L2 两两比对（后来又复核为 1916 条）：0.92–0.95 有 75 对，0.95+ 有 14 对。反例：

| 相似度 | 两条内容 | 问题 |
|---|---|---|
| 0.980 | 越南北宁出差 ↔ 桥头新友公司出差 | 两次不同出差 |
| 0.955 | 10/11 巡检 ↔ 10/12 巡检 | 不同日期/版本 |
| 0.953 | 9/27 做梦日志 ↔ 9/30 做梦日志 | 不同日期 |

光调阈值没用（0.98 连 0.97 都拦不住），只能再加一道内容级校验。

### 最终判据（`findSemanticDuplicate`）

两关都过才判重复：
1. 向量相似度 ≥ `DEFAULT_SEMANTIC_DEDUP_THRESHOLD`（0.92）
2. `isCoveredBy(新内容, 旧内容)`：日期/多段版本号不冲突 **且** `containment(新, 旧) ≥ 0.8`

`containment(a,b) = |tokens(a) ∩ tokens(b)| / |tokens(a)|`，**不对称**。
用不对称的覆盖度而不是对称重合度，是因为查重要回答的问题是「新内容有没有带来新东西」：
新内容被旧记忆覆盖才算重复；新内容更详细（旧 ⊂ 新）时必须保留新的。

阈值 0.8 的实测依据：89 对 ≥0.92 配对里两个方向的 containment 最高只有 **0.86**，
互补型配对普遍 ≤0.6。所以 0.8 实际上只拦「近乎逐字复述」——这是有意的：
冗余留给 pruner 降级到 L3（可检索、可回迁），写入时丢信息则不可逆。

### 查重候选必须排除已失效记忆

`markInvalid` 只改 `invalidAt`，行还在表里。候选不筛 `invalidAt > 0` 时，
`add()` 会命中一条已作废的记忆并返回它的 id，新事实直接不落库。

### 存量清理：先分簇再判读，绝不按相似度批量删

36 个「过闸」簇里实测只有 16 簇是纯复述，其余是互补细节、进度快照、同一事件不同层面。
逐簇判读四类：

| 类型 | 特征 | 处理 |
|---|---|---|
| 纯复述 | 同事实不同说法，一方基本被另一方覆盖 | 合并，保留信息最全的一条 |
| 互补细节 | 各条各说一半（如同一配置的四个字段） | 全留 |
| 进度快照 | 同一任务的中间态，互相矛盾 | 留最新，旧的过时 |
| 垃圾 | 裸 JSON、查询片段、`用户请求 X` 空壳 | 删 |

「保留最长的一条」只能当启发式：最长那条常是拼接体，也可能不含最关键的结论
（要按内容挑，例如含编译命令/根因分析的那条）。

### 0.92 还用在 pruner 的近重复分组

`DreamLoop` 的 L2 容量治理把候选交给 `pruner.partitionNearDuplicates(selected, 0.92)`：同组只降级多余的说法，代表留在 L2。这里仍是对称阈值、没有内容闸。降级到 L3 可逆（检索命中会回迁），风险远低于写入路径，但不要求它和写入路径同口径的话，会出现「写入时拦住了、做梦时照样降级」的错位。改阈值或判据时两处一起看。

### 改判重逻辑的验证方式

单测用真实配对做样本，集成测试用真实 LanceDB 表；改完后把修复 stash 掉再跑一遍，
确认测试会红，然后恢复。只跑「全绿」不能证明测试覆盖了这次改动。
