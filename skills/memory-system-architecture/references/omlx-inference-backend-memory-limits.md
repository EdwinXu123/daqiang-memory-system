# oMLX 推理后端：内存上限与"把机器吃穿"事故

记忆系统（Dream Loop 的记忆整理、bge-m3 向量化）在这台 Mac mini 上走本地 **oMLX**。
它默认的内存策略在 16GB 机器上是**注定爆**的，不是偶发。2026-10-24 那次直接导致
内核 panic 重启，连带网盘服务整夜挂。

## 它是谁、跑在哪

- 服务地址：`http://127.0.0.1:28789`（OpenAI 兼容 `/v1/chat/completions`、`/v1/embeddings`）
- 进程：`/Applications/oMLX.app/Contents/MacOS/python3 -m omlx.cli serve --base-path ~/.omlx --port 28789`
- 由 `oMLX.app`（GUI）拉起，**不是 launchd job**，杀 GUI 不一定能控制它的生命周期
- 配置：`~/.omlx/settings.json`；模型清单：`~/.omlx/model_settings.json`；日志：`~/.omlx/logs/server.log`
- 代码位置（要读实现就看这里）：`/Applications/oMLX.app/Contents/Resources/omlx/`
  - `settings.py` —— 内存上限的换算逻辑
  - `server.py` —— CLI 参数与 engine pool
  - `admin/routes.py` —— 热改设置的 HTTP 接口

## 内存上限是怎么算的（关键）

`settings.py` 里两个字段，默认都是字符串 `"auto"`：

| 字段 | auto 的语义 | 16GB 机器上的实际值 |
|---|---|---|
| `model.max_model_memory` | `(总内存 − reserve) × 0.9` | **12.8 GB** |
| `memory.max_process_memory` | `总内存 − reserve` | **12.8 GB** |

其中 `_adaptive_system_reserve(total) = clamp(total × 0.20, 2GB, 8GB)`，16GB → 3.2GB。

**死局在哪**：oMLX 认为可以吃 12.8GB，只给系统留 3.2GB。但这台机器上常驻的
飞书 + Hermes gateway + OpenClaw + oMLX GUI 本身就要 4GB+。等于开局越界，一跑模型就颠簸。

崩溃现场证据（可作为判据复用）：
- 两个 python 进程各占 ~9.4GB / 8.4GB（`JetsamEvent-*.ips` 里 `rpages × 16384`）
- 内核 panic：`Compressor Info: 100% of compressed pages limit (BAD) ... with 20 swapfiles`
  + `userspace watchdog timeout: no successful checkins from WindowServer (131 seconds)`
- 崩溃前性能崩塌：embedding 单次 **267 秒**、4B 模型 **0.9 tok/s**（正常 20–40）
  → 这是 swap 颠簸的症状，**不要**去调 temperature/模型参数，要去修内存上限

## 热改（不重启，不打断记忆系统）★推荐做法

oMLX 有 admin 接口，改完立即 runtime 生效并落盘 `settings.json`：

```bash
# 读当前值（system.auto_model_memory 会告诉你 auto 算出来是多少）
curl -s http://127.0.0.1:28789/admin/api/global-settings | python3 -m json.tool

# 改上限 —— 请求体是平铺字段，不是嵌套
curl -s -X POST http://127.0.0.1:28789/admin/api/global-settings \
  -H "Content-Type: application/json" \
  -d '{"max_model_memory":"6GB","max_process_memory":"8GB"}'
# 成功标志: {"success":true, "runtime_applied":["max_model_memory","max_process_memory"]}
```

- `runtime_applied` 里列出了这两个 key，就说明**已热生效**，不需要重启服务
- 改完必须**读回验证**：GET 一次看字段值，再 `cat ~/.omlx/settings.json` 看是否落盘
- 改前先备份：`cp -a ~/.omlx/settings.json ~/.omlx/settings.json.bak-$(date +%Y%m%d-%H%M%S)`
- 取值语法：`"6GB"` / `"50%"` / `"disabled"`（= 不限，危险）；`max_process_memory`
  也接受百分比，`parse_size` 失败才回落到绝对大小——写 `"8GB"` 是最稳的

## 16GB 机器内存配额（现行 live 值）

**Live 值（2026-11-13 大哥批准热改）**：`max_model_memory=10GB` + `max_process_memory=12GB`。
理由：模型池现在装着 9B OptiQ-4bit（estimated 7.84GB），旧 6G/8G 装不下；12G 进程上限贴着上次 panic 区（auto=12.8G 撑爆那次），但上限≠实际占用（当时实际 ~3GB）。
**加载 9B 后 current_model_memory ~7.8GB，主动盯 /health，内存吃紧先报大哥再调。**

旧推荐（9B 进池前，纯 4B 场景仍成立）：process `8GB` / model `6GB`（4B-4bit 权重约 2.5GB，加 prefix/KV cache 够用）。

## 其它相关旋钮（改了要留意副作用）

- `scheduler.max_concurrent_requests`（默认 4）—— 并发越多，KV/prefix cache 同时占的份数越多，
  16GB 机器上 4 路并发偏猛；记忆系统基本串行，降到 2 更安全
- `cache.hot_cache_max_size`（默认 3GB）、`ssd_cache_max_size`（默认 22GB）、
  `initial_cache_blocks`（默认 256，**改动需要重启才生效**）
- `memory.prefill_memory_guard`（默认 true）—— 保留，别关

## 一个模型一个进程

oMLX 的 engine pool 按模型分进程：跑 `Qwen3.5-4B-MLX-4bit` + `bge-m3-mlx-4bit`
就是**两个 python 进程**。所以 panel 里看到"两个 python 各占几个 G"并不一定是泄漏，
是模型池的正常形态；真正吃内存的是 prefix cache（2048 token × 32 层一块）。

## 排查口诀

1. 机器变慢 / 被杀进程 / 突然重启 → 先看 `JetsamEvent-*.ips` 里谁最大，再看 `panicString`
2. 最大的是 oMLX 的 python → 查 `settings.json` 两个 memory 字段是不是 `auto`
3. 是 `auto` → 按上表改成绝对值（热改），然后读回验证
4. 服务变慢但内存没爆 → 才轮到看模型/采样参数
