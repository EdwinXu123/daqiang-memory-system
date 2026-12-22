# L2 重复记忆与查重缺口（2026-10-24 发现，未修）

> 本文件是 SKILL.md「稳定性与容量治理」一节的补充，应作为**第 8 条**并入该节。
> （curator 轮次无法 patch 存量 SKILL.md，需前台会话补指针：
> `### 8. L2 重复记忆：搜索晋级路径完全不查重` → 见 `references/l2-duplicate-memories-2026-10-24.md`）

## 症状与实测数据

对 L2 全量（1016 条）做重复检测：

```
L2 总条数: 1016
完全相同: 23 组，多出 70 条（占 6.9%）
前 40 字相同: 9 组，多出 16 条

其中跨批次产生（createdAt 间隔 > 2 分钟）: 19 组
同批次内（间隔 < 2 分钟）: 4 组
```

具体重复样例：

| 次数 | 分数 | 内容 |
|---|---|---|
| x5 | 5,5,5,5,5 | 测试记忆系统完全正常 |
| x2 | 5,5 | 今天测试记忆系统修复结果 |
| x2 | 7,5 | 大哥上周去越南出差了 ← **真实内容也重复** |

**在持续增长**：上午测到 1014 条，做几轮搜索测试后变 1016 条 —— 新增的 2 条就是搜索带进来的。这说明它不是历史遗留，而是有源源不断的产生路径。

时间跨度（0.7~1.1 小时）证明这不是同一次做梦的批次内问题，而是**跨批次反复写入同一内容**。

## 根因：两条写入路径，只有一条查重

| 路径 | 代码位置 | 查重情况 |
|---|---|---|
| 做梦（每天 03:00） | `dreamloop.ts:283` | 有查重，但只比 `content.substring(0, 100)` |
| 搜索晋级（路 B） | `system.ts:promoteFragmentFromLayer4()` | **完全没有**，第 557 行直接 `memories.add()` |

做梦路径的代码：

```ts
const existingIds = new Set(memories.map(m => m.content.substring(0, 100)));
// ...
const contentKey = memory.content.substring(0, 100);
if (existingIds.has(contentKey)) { skippedExisting++; continue; }
if (addedThisBatchContents.has(contentKey)) { skippedInternal++; continue; }
```

注意 `memories` 是在 while 循环内每批重新 `getAll()` 的（`dreamloop.ts:247`），所以跨批次能查到 —— 查重逻辑本身接得对，问题在**比较方式**和**另一条路径没接**。

### `substring(0, 100)` 为什么两头都吃亏

- **漏判**：内容超过 100 字时，只要前 100 字不同就当作新记忆放行。长记忆（总结类）尤其容易漏。
- **误杀**：前 100 字相同、后面完全不同的两条会被当成重复，后者被丢弃。

### 路 B 为什么会产生重复

`promoteFragmentFromLayer4()` 的调用场景是：检索时 L4 兜底命中一条未做梦的碎片 → LLM 提炼 → 写 L2。

同一句话出现在**不同会话**的碎片里（比如早晚各说一次「上周去越南出差了」），它们是两条独立的碎片记录，各自会被检索命中、各自提炼、各自 `add()` —— 而 add 前不查 L2，于是 L2 里出现两条一样的。

一旦某条碎片被 `markDreamed`，它自己不会再晋级；但**同一语义的其他碎片仍在库里**，还会继续晋级。

## 影响

1. **检索名额浪费**：搜「越南出差」返回两条相同内容，本来能返回两条不同信息
2. **容量虚高**：容量治理按 2000 条上限算，实际有效记忆只有 94%
3. **清完还会长**：只要搜索还在触发晋级，重复就持续产生 —— 只清存量是白干

## 排查脚本

`scripts/check-duplicates.js`（已落地在本 skill 的脚本清单里，位于项目 `~/Project/memory-system/scripts/`）：

```bash
cd ~/Project/memory-system && node scripts/check-duplicates.js
```

输出四个维度：
1. **完全相同**（`String(content).trim()` 相等）—— 组数 + 多出条数 + 分数组合
2. **前 40 字相同**（归一化去空格标点后截断）—— 近似重复
3. **分数分布** —— 判断是否集中在 5 分（低质量批量写入的特征）
4. **短于 20 字的内容** —— 碎片残留/测试数据

脚本内用 `createdAt` 间隔区分批次：

```js
const span = (times[times.length-1] - times[0]) / 1000;
if (span < 120) sameBatch++; else differentTime++;
```

`span < 120 秒` = 同一次做梦的批次内问题（consolidate 的 merge 没合住）；
`span > 120 秒` = 跨批次问题（查重没拦住）。**这个区分决定了该修哪一处**，别看重复数就直接下结论。

## 修法建议（已报给用户，待批，未实施）

1. **晋级前查重**（治本）
   - FTS 精确匹配 `summarizedContent`，或
   - embedding 相似度 > 0.95 视为重复
   - 命中就跳过 `add()`，但**仍要 `markDreamed([fragment.id])`** —— 否则这条碎片下次搜索还会被捞出来再提炼一遍，白烧 LLM

2. **做梦查重改严**（治漏）
   - 从 `substring(0, 100)` 改成归一化全文比对（去空格、标点、大小写）
   - 若要保留"近似重复"判定能力，用 embedding cosine 而非字符串截断

3. **清理存量 70 条**（治标）
   - 按内容分组，每组保留 `score` 最高那条
   - 删前备份到 `data/refined_dup_backup_YYYYMMDD.json`

**顺序很重要**：先修 1 和 2 再清 3，否则清完立刻又长回来（这和 L2 垃圾记忆、JSON 壳的教训完全一样 —— 见 SKILL.md「L2 垃圾记忆防护」一节里的"两条回流路径"）。

## 相关但独立的问题

- `promoteFragmentFromLayer4()` 历史上还缺质量校验（会把模型拒绝回复存成记忆）→ 已在 `REFUSAL_PATTERN` + `unwrapJsonText` 修复，见 SKILL.md「L2 垃圾记忆防护」
- 零向量污染（`embedBatch` 失败推 0 向量）会让重复检测的 embedding 相似度失效 —— 比对前先排除全 0 向量（见 `scripts/check-zero-vectors.js`）
