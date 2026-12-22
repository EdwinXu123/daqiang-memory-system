# 检索质量评估与优化（可复现）

## 评估 harness（不要重造）

- 位置：`~/.hermes/memory-eval/`
  - `eval-set.json`：45 题（39 正题 + 6 负样本），每题带 `expect` 期望事实
  - `eval-run.js <标签> [配置覆盖JSON]`：从真库拷副本跑，输出 `~/.hermes/cache/scratch/eval-<标签>.json`，**不碰真库**
  - `diag-rank.js`：看候选池里正确条目排第几（limit=40）
  - `diag-config.js <标签> <覆盖> <题号>`：对比不同配置下正确条目的名次
  - `diag-presence.js`：统计期望事实在 L2/L4 的存在性与命中关系
- 跑法：`cd ~/.hermes/memory-eval && node eval-run.js 标签 '{"retrieval":{"llmRerank":"off"}}'`
- 指标口径：hit1/hit5/hit10、MRR、负样本泄漏、延迟；只算精选记忆（L2）另有一列。

## 2026-12 实测结论（39 正题）

| 配置 | hit5 | hit1 | MRR |
|---|---|---|---|
| 原始基线 | 51.3% | 20.5% | 0.340 |
| 只调参数（权重/MMR λ/RRF/minScore/L4） | 43-51% | 10-29% | 0.24-0.38 |
| LLM 语义重排（多次运行） | 72-80% | 64-77% | 0.68-0.79 |

要点：
- **调参没用**：所有权重/阈值/融合方式都在噪音范围内，默认值不动。
- **L4 兜底从未救回答案**：20 次命中全来自 L2；`l4Fallback=always` 与 `off` 命中率相同，只是慢（8.3s vs 0.09s）。只在 L4 里的事实等于搜不到。
- **失败三分类**：答案不在 L2（约 5/19）、在 L2 但前 40 搜不到（约 3/19）、搜到但排 10-35 名（约 11/19，大头）。
- **时效加分（recency 0.3）只会把正确答案往后挤**，默认改 0 实测更好。

## 已落地的检索改动

1. `system.ts`：LLM 语义重排 `llmRerank()`，配置 `retrieval.llmRerank`（默认 auto）。15s 超时，失败/解析不了返回 null 退回 MMR；连续失败 2 次熔断 60s。
2. `rerank.ts`：recencyWeight 默认 0.3 → 0；`exactMatch` 条目相关性直接给 1。
3. `query-rewriter.ts`：新增 `semantic` 字段（只去口语、不做同义词展开），删词用空格替换避免「我Hugo」粘连。
4. `hybrid.ts`：embedding 用 `semantic` 而不是带 `|config|settings` 的展开串；新增精确标识符 L4 兜底 `extractExactTokens()` + `searchLayer4ExactTokens()`（哈希/IP/路径/版本号逐字子串匹配，路径额外取末段），MMR 里 `exactMatch` 给满分。

## 还剩没解决

- 只在 L4 的硬事实（用户问得笼统、查询里没有可精确匹配的词）→ 需要动做梦摘要的取舍，风险大，未做。
- 个别题目的期望值过宽（如「14」「25」「2.0」），评估数字有一两个题的误差。
- LLM 重排有运行间波动（±2 题），比较配置时要么跑多次，要么用 `llmRerank=off` 做确定性对照。
