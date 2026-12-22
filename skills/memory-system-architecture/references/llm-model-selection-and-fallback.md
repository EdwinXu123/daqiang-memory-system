# 做梦模型选型对照与主备回退

## 怎么评一个模型适不适合做梦的 JSON 步骤

1. **先看格式合规，再看判断质量**。这一步要求只输出 JSON；交不出可解析 JSON 的模型直接淘汰，参数量再大也不用。实测 9B 类的推理型模型会一直自言自语到 token 上限，三次（1600/4000/4000 tokens）都没给出 JSON。
2. **用带标准答案的配对做对照**，不要用线上配对反推：按 embedding 相似度从库里重建「当时那一对」会配错（相似度 0 或 -1），测出来的结果没有意义。手写 10 组覆盖 superseded / complement / unrelated / conflict 四类，其中「不该失效」的至少 4 组。
3. **判分只看二元决定**：会不会把旧记忆标成失效（verdict === superseded）。四类标签是否完全一致只是参考，因为 conflict vs superseded 本身就有人为判断空间。
4. 同一 prompt、temperature 0，一次只换模型。

## 实测结果（10 组，生产 prompt）

| 模型 | 二元正确 | 四类完全一致 | 耗时 | 备注 |
|---|---|---|---|---|
| agnes-3.0-flash（云端） | 9/10 | 9/10 | 4s | 唯一错的是「LanceDB vs PostgreSQL」这种本来分不清的 conflict |
| Qwen3.5-4B-MLX-4bit（本机） | 8/10 | 7/10 | 31s | 两处错都是「不该失效却标了」 |
| DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic-4bit（本机） | — | — | 260s | 三次都没输出 JSON，不可用 |

样本只有 10 组，9/10 与 8/10 的差距不具统计意义；能确定的是 4B 在「不该失效」的组上系统性偏错，9B 连格式都交不出。

## 主备回退配置（.env）

```
LLM_API_KEY=<云端 key>
LLM_BASE_URL=https://apihub.agnes-ai.cn/v1
LLM_MODEL=agnes-3.0-flash
FALLBACK_LLM_BASE_URL=http://localhost:28789/v1
FALLBACK_LLM_MODEL=Qwen3.5-4B-MLX-4bit
FALLBACK_LLM_API_KEY=local
```

`src/dreaming/llm.ts` 的 `complete()` 先走主模型（重试 5 次，指数退避、429 优先用 Retry-After），失败后自动用兜底模型再跑一次，日志打印 `回退到 <model>`。

**验证回退真的能工作**：把主模型指向死端口跑一个探针，看到 `主模型(dead-model)不可用，回退到 Qwen3.5-4B-MLX-4bit: connect ECONNREFUSED` 且拿到正常输出才算过。

## 探针脚本的坑：.env 会覆盖你设的环境变量

`llm.ts` 在 require 时加载 `.env`（dotenv override），所以在 `require` **之前**设的 `process.env.LLM_*` 会被覆盖，探针会静默地测到生产模型而不是你想要的失败路径。正确顺序：先 require，再设环境变量，最后 `new OpenClawLLM()`。
