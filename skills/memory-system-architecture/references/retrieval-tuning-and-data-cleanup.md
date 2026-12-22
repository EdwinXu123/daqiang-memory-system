# 检索调参 + L2 数据清洗（2026-10-24 实操记录）

覆盖三件事：`retrieve()` 返回值 bug、MMR 多样性权重调参、L2 垃圾记忆清理。
全部经过实测验证，含可复用脚本。

---

## 1. retrieve() 忽略 limit（已修）

**症状**：`ov.js search` 传 `limit=10`，实际返回 41 条。

**根因** `src/system.ts` 末尾（原 371 行附近）：

```ts
const reranked = this.reranker.rerank(results, queryEmbedding, limit, signalStatsMap);  // 算了
...
return results.map(r => ({ content: r.content, ... }));   // ← 却返回 results，reranked 被丢弃
```

MMR 重排 + limit 截断的结果算出来了没被用，等于 `limit` 参数失效。改成 `return reranked.map(...)` 即可。

**验证**：同一查询 41 条 → 10 条；`npx tsc` 重新编译后 `dist/system.js` 生效。
（改完记得 `npx tsc`，CLI 跑的是 `dist/`，不改源码不编译等于没改。）

---

## 2. MMR 多样性权重（mmrLambda）调参

**参数语义**：`finalScore = lambda × 相关性 + (1−lambda) × 多样性`。
lambda 越高越偏向"最相关"，越低越偏向"结果之间不重复"。

**A/B 实测**（查询「飞书 表格 markdown」，垃圾数据未清理时）：

| lambda | 前 3 条 | 结论 |
|--------|---------|------|
| 0.3（偏多样） | 垃圾、垃圾、垃圾 | 真答案排到第 4 |
| 0.5（原默认） | 垃圾、垃圾、垃圾 | 同上 |
| 0.8（改造后） | 垃圾、答案、答案 | 只有 1 条垃圾，第 2 条即正解 |

**结论**：个人记忆检索场景应偏高相关性，旧默认 0.5 明显偏多样性——没有真正相关内容时，"求多样性"规则会把不相干的条目顶到前面。

**改法（不动代码）**：项目根建 `memory-config.json`：

```json
{ "retrieval": { "mmrLambda": 0.8 } }
```

加载优先级（`config/index.ts`）：`~/.openclaw/memory-config.json` → `<项目根>/memory-config.json` → env 默认。
生效验证：日志出现 `[Config] 从文件加载配置: .../memory-config.json`。
回退：删掉这个文件即可。

---

## 3. L2 垃圾记忆清理（含根因）

### 症状
搜索时前几条是模型元回复：

```
{"status": "No information to extract", "message": "Input 'test1' contains no meaningful..."}
无法提炼有效内容，因为输入片段为占位符文本，未包含实际对话信息。
```

### 根因链
L4 有 2 条纯测试碎片（`content="test1"` 和 `"健康检查测试-<ts>"`）→ dream 提炼失败，把"我提炼不出"这句话本身写成 L2 记忆 → 每次搜索命中 L4 碎片，**路 B 即时晋级**又把它们写回 L2。**只清 L2 不删 L4 源头 = 必然复发。**

### 顺序（必须按这个来）
1. 精确 ID 删 L4 测试碎片 → `scripts/cleanup-test-fragments.js --delete`
2. 再清 L2 → `scripts/cleanup-junk.js --delete`
3. 跑一次 search，再查一次 L2，确认不复发

### ⚠️ 正则误伤教训（差点删掉真实记忆）
第一版宽正则 `无法提炼|未包含|没有提供|输入片段|内容为空|test1` 命中 6 条，其中 1 条是**真实技术结论**：

```
[score=7] FTS 索引对"大猩猩"、"笑话"等词返回 0 条，原因是笑话正文中未包含这些词汇...
```

只因为含「未包含」三个字就被划进垃圾。L4 侧同类误伤更大：命中 12 条，其中 10 条是讨论 `test1234` 弱密码黑名单的正常对话。

**规则**：
- 只匹配"模型元回复"强特征：`无法提炼|未能提炼|占位符|无法提取有效|test1|No information to extract|No specific information|No meaningful content`
- **禁用泛词**：`未包含`、`没有提供`、`输入片段`、`内容为空`
- L4 侧**按精确 ID 或 ID 前缀删**，不要用内容正则（`test1-1787569941496` 这种人为 ID 前缀是安全的）
- **删之前必须把命中条目逐条打出来看**，`--delete` 前先只报告模式跑一遍

### 现有脚本（`~/Project/memory-system/scripts/`）
| 脚本 | 作用 | 默认行为 |
|------|------|----------|
| `cleanup-junk.js` | 查/删 L2 垃圾记忆 | 只报告，`--delete` 才删 |
| `cleanup-test-fragments.js` | 查/删 L4 测试碎片（源头） | 只报告，`--delete` 才删 |

两者都会自动备份到 `data/refined_junk_backup_YYYYMMDD.json` / `data/raw_test_fragments_backup_YYYYMMDD.json`。

---

## 4. 解释数据量变化前必读

**每跑一次 `search`/`retrieve` 都会让 L2 变多**：路 B（L4 兜底命中 → LLM 摘要 → 写入 L2）。一次测试搜索后 L2 从 941 涨到 948 属正常。
同理归档数会减少——L3 被搜到会恢复回 L2 并从 L3 删除。
所以「清理后总数又涨了」不等于清理失败，先看垃圾命中数是否归零。

---

## 5. 已知遗留问题（未修）

**L2 里 145/948（15%）记忆是裸露 JSON 壳**：

```
{ "core_info": "今天喝了 30 瓶可乐" }
{"核心信息": "测试修复后能否保存"}
```

信息有效但被 JSON 包着。根因：consolidate 的 prompt 让模型输出 JSON，代码没解析就整段存进 `content`。
修法：`consolidate.ts` 解析提取 content 字段 + 清洗存量 145 条。属于单独工作项。

---

## 6. 向大哥汇报这类结论的口径

本次被连问两次「啥意思？不明白」「看不懂」，共同点是：我贴了代码/参数名却没给生活化解释。

- **先一句话结论 + 数字**，再上证据（例：「我让它搜 10 条，它扔给我 41 条」）
- 术语必配类比：MMR 多样性权重 =「你让它搜飞书表格，它非要塞几条不相关的进来占位」；返回值 bug =「后厨炒好装盘了，端上桌的是整锅」
- 给建议时**带对照实验数据**，不要只说"我觉得该调"——调权重那次就是先跑 0.3/0.5/0.8 三组再开口
- 破坏性操作（删数据）先只报告、逐条列命中内容，等一句「删」再动手
