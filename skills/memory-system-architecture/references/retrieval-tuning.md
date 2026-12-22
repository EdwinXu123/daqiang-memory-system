# 检索质量调优：评估方法与实测结论

## 评估集（可复现）

- 位置：`~/.hermes/memory-eval/`
  - `eval-set.json`：45 题（39 正题 + 6 负样本），覆盖短词 / 问句 / 口语指代 / 精确查询，每题带期望事实
  - `eval-run.js`：`node eval-run.js <标签> '<json 覆盖>'`，例 `node eval-run.js mmr06 '{"retrieval":{"mmrLambda":0.6}}'`
  - 诊断脚本：`diag-fails.js`（失败题逐题看 top10）、`diag-rank.js`（放宽到 40 条看正确条目名次）、`diag-presence.js`（期望事实在 L2/L4 的存在性）、`why-miss.js`（正确条目的余弦分）、`probe-exact.js`（精确标识符兜底）
- 每次运行都会把真库**复制一份**到 `eval-runs/<标签>/`，绝不碰真库；结果写到 `~/.hermes/cache/scratch/eval-<标签>.json`
- 指标：Hit@1 / Hit@5 / Hit@10、MRR、负样本泄漏、每题延迟

## 基线（39 正题）

Hit@1 20.5% | Hit@5 51.3% | Hit@10 64.1% | MRR 0.340

## 有效的改动

1. **LLM 语义重排**（`system.ts` 的 `llmRerank`，配置 `retrieval.llmRerank: auto|off`）：候选交模型按「是否真的回答了问题」挑前 N，失败/超时退回 MMR，连续失败熔断 60 秒。
   - 效果：Hit@5 51.3% → 72-80%，MRR 0.34 → 0.68-0.79，逐题 10 涨 0 跌
   - 注意：模型输出非确定，同一配置多次运行会差 ±2 题，别把单次差异当结论
   - 代价：每查询多一次 LLM 调用，p90 延迟 10-17 秒
2. **精确标识符兜底**（`hybrid.ts` 的 `extractExactTokens` / `searchLayer4ExactTokens`）：查询含哈希 / IP / 路径 / 版本号时，在 L4 原文按子串匹配，命中给满相关分（路径会补末段）。这 5 条探针查询全部从「找不到」变成第 1 名。
3. **embedding 用干净查询**（`query-rewriter.ts` 的 `semantic` 字段）：同义词展开（`服务|service|daemon`）只留给关键词检索，不要拿去算向量。
4. **MMR 时效权重设 0**（`rerank.ts`）：实测只会把正确答案往后挤。

## 试过但无效（别重复）

- 向量/关键词权重 0.6/0.4、0.5/0.5
- minScore 0.4 / 0.3（反而明显更差）
- MMR λ = 0.5 / 0.6 / 1.0
- RRF 融合（明显更差）
- L4 兜底 always / off（命中率相同，always 只是慢 8 秒）
- 重排候选池从 20 放宽到 40（无差异，p90 更慢）

## 剩余失败的两类原因

1. **事实没进 L2**：只在 L4 原始碎片里。L4 兜底救不回来（评估里 20 次命中全部来自 L2，L4 贡献 0）。根治要改做梦摘要的取舍，风险大。
2. **向量分不出「沾边」和「真答案」**：正确条目余弦 0.72-0.77，仍排 30 名开外。可考虑同义词扩写（仅关键词侧）、换 embedding 模型、LLM 查询改写。

## 坑

- 评估跑的是库副本，L3 恢复 / L4 晋级会写副本，不会影响真库，但也意味着每次都要从真库重新拷。
- `memory-eval` 里的旧 json 可能来自不同题集版本（28 / 39 / 45），比较数字前先看 `summary.n`。
