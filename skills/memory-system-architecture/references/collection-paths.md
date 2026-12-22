# 对话采集通路（L4 是谁在写）

查记忆系统「碎片从哪来」时，先看这张表，别只看插件。

| 来源 | 写入者 | 去向 |
|------|--------|------|
| OpenClaw 对话 | `~/.openclaw/workspace/hooks/save-fragment/handler.js`（轮询 openclaw-agent.sqlite 的 transcript_events） | L4 raw_fragments，agent=openclaw |
| Hermes 对话 | `hermes-post-llm-call.sh` → `.mjs`，由 Hermes 的 `post_llm_call` 钩子触发（配置在 `~/.hermes/config.yaml` 的 `hooks:`） | L4 raw_fragments，agent=hermes |
| Hermes 会话结束 | `hermes-session-summary.sh`（`on_session_end`） | 会话摘要 |

## 关键事实

- daqiang 插件（`~/.hermes/plugins/daqiang/__init__.py`）**不负责采集**：只做 L1 prefetch（直读 DREAM_MEMORY.md）和工具调用（memory_search / memory_add）。`sync_turn` 是空实现。
- L2 只能由做梦产生；插件或采集器直接写 L2 是错的，会与 L4 重复并挤占 L2 上限。
- 过滤规则只有一份：`save-fragment/filters.js`，handler.js 与 hermes-post-llm-call.mjs 共用。改过滤规则改这里，别在两边各改一份。
- 规则只挡明显非对话内容：心跳整条、后台任务通知（`[Background process …]`）、内部上下文标记、NO_REPLY、超长无断词垃圾（≥3000 且单个无空白片段 >3000）。不摘要、不按长短砍。
- 大哥决定：L4 不做密钥脱敏（单人使用）。
- 清理 L2 里的原始对话时：先核对 L4 是否有原文；有原文的直接删，没原文的转 L3（reason 标记），确认 L3 写入成功后再删 L2，并先全量备份。
