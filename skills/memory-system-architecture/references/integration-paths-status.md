# 大强记忆代码清单（现役组件与核对命令）

被问「跟大强记忆有关的代码都有哪些 / 有没有未提交改动」时，按这张表逐块核，别凭记忆里的旧路径。**每一条都实测过**（2026-12 复核）。

## 全部代码的 4 个落点

| 块 | 路径 | 是否 git 仓库 | 说明 |
|---|---|---|---|
| 核心库 | `~/Project/memory-system/` | ✅ 是（`main`，**无 remote**） | 40 个 ts 文件、~1.3 万行；`dist/` 是各 hook / CLI / cron 实际加载的构建产物 |
| OpenClaw hook | `~/.openclaw/workspace/hooks/save-fragment/` | ✅ 是（独立 git 仓库） | handler.js + filters.js + hermes-*.sh/.mjs；有若干未跟踪的 `.bak-*` 备份文件 |
| Hermes 插件 | `~/.hermes/plugins/daqiang/`（`plugin.yaml` + `__init__.py`） | ❌ 否 | MemoryProvider，读走子进程 `bin/ov.js`；改它要 `hermes gateway restart` |
| 文档/skill/评估 | `~/.hermes/skills/memory-system-architecture/`、`~/.hermes/skills/daqiang-dream-loop/`、`~/.openclaw/agents/main/agent/workshop-skills/daqiang-memory-query/`（含 `scripts/day-activity.cjs`）、`~/.hermes/memory-eval/` | ❌ 否 | 不进 git |

> 注意：`~/.hermes/hermes-agent/plugins/memory/daqiang/` **不存在**（这是旧笔记的错误路径）；Hermes 插件在顶层 `~/.hermes/plugins/daqiang/`，`config.yaml` 的 `memory.provider: daqiang` 也确实生效。

## OpenClaw 侧

| 组件 | 位置 / 值 |
|---|---|
| 碎片 hook 常驻进程 | `save-fragment/handler.js`（轮询 `~/.openclaw/agents/main/agent/openclaw-agent.sqlite` 的 `transcript_events`）→ 写 L4 `agent=openclaw` |
| Hermes 写 L4 的钩子 | `save-fragment/hermes-post-llm-call.sh` → 后台 `hermes-post-llm-call.mjs`（每轮 fork，写 `agent=hermes`） |
| 过滤规则（单一实现） | `save-fragment/filters.js` |
| hook 注册 | `~/.openclaw/openclaw.json` → `hooks.internal.entries.save-fragment.enabled = true`（`session-memory` / `load-session-memory` 为 false） |
| 进程守护 | `~/Library/LaunchAgents/com.xu.memory-hook.plist`（独立 LaunchAgent，**不是**网关子进程） |
| 手动拉起 | `~/.openclaw/workspace/start-memory-hook.sh` |
| 做梦定时 | OpenClaw cron job `9b9e4b0e-d2bc-4e7c-be55-b8d4f72b38c0`「记忆系统做梦整理」：存在 `~/.openclaw/state/openclaw.sqlite` 的 `cron_jobs` 表（`job_json`），`0 3 * * *` / `Asia/Shanghai` / `payload.kind=command` 跑 `node dist/cron-dream.js` |
| 废配置 | `~/Library/LaunchAgents/com.daqiang.memory-dream.plist.bak.deadref`（已停，别碰） |

## Hermes 侧

| 组件 | 位置 / 值 |
|---|---|
| memory provider 配置 | `~/.hermes/config.yaml` → `memory.provider: daqiang` |
| 写 L4 钩子注册 | `~/.hermes/config.yaml` → `hooks.post_llm_call` → `save-fragment/hermes-post-llm-call.sh` |
| ⚠️ 已失效但仍在注册 | `hooks.on_session_end` → `hermes-session-summary.sh/.mjs`：调 `ms.generateSessionSummary`（该方法已被删）→ 每次 session 结束（>3 条消息）日志打 `✗ 摘要生成失败: ms.generateSessionSummary is not a function`。清理时 config 与两个脚本一起删 |

## 清理未提交改动/审计时的核对命令

```bash
cd ~/Project/memory-system && git status --short && git log -1 --oneline
git -C ~/.openclaw/workspace/hooks/save-fragment status --short

# 全套组件核对
ls ~/.hermes/plugins/daqiang/ ~/.openclaw/workspace/hooks/save-fragment/
grep -n -A10 '^hooks:' ~/.hermes/config.yaml
grep -n 'save-fragment' ~/.openclaw/openclaw.json
sqlite3 ~/.openclaw/state/openclaw.sqlite "SELECT job_id,name,payload_kind FROM cron_jobs;"
```

**只有核心库和 save-fragment 两处是 git 仓库**（均无 remote，所以没有「未推送」一说）；Hermes 插件 / skill / memory-eval 不在 git 下，谈不上提交。`~/.openclaw/cron/jobs.json` 只剩 `.migrated`/`.bak`，别翻它找 job。
