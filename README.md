# memory-system

[![CI](https://github.com/EdwinXu123/daqiang-memory-system/actions/workflows/ci.yml/badge.svg)](https://github.com/EdwinXu123/daqiang-memory-system/actions/workflows/ci.yml)

外挂式、可自托管的 **Agent 长期记忆系统**：把 OpenClaw / Hermes 这类 AI 助手对话里的碎片自动采集下来，每晚做一次「做梦」整理（去重、合并、冲突检测、评分、分层），检索时按 4 层逐级回退。

- **完全外挂**：不改宿主 Agent 的代码，只通过 hook / 插件接入
- **数据全在本机**：LanceDB 向量库 + 一个 Markdown 快照文件，不依赖任何云服务
- **模型可换**：任何 OpenAI 兼容的 LLM / Embedding 接口（通过环境变量配置）

## 四层记忆

| 层 | 存储 | 作用 |
|---|---|---|
| L1 | `DREAM_MEMORY.md` | 精炼后的记忆快照，检索时先看它（毫秒级、可当缓存） |
| L2 | `refined_memory`（LanceDB） | 做梦整理出的「记忆」，检索主力 |
| L3 | `archived_memory`（LanceDB） | 过期/低价值记忆归档，兜底检索 |
| L4 | `raw_fragments`（LanceDB） | 对话原始碎片，L2 的原料与最终兜底 |

检索管线：L1 BM25 → L2/L3 向量 + FTS（ANN+FTS 混合）→ 不足阈值时回退 L4 → MMR 重排。

## 目录结构

```
src/                     核心库（TypeScript）
  system.ts              组装入口 createMemorySystem
  data/                  LanceDB 客户端、各层 store、profile/event/skill/resource 存储
  dreaming/              做梦循环：consolidate / pruner / llm / lock / prompts
  retrieval/             BM25、hybrid 检索、query rewriter、rerank、MMR
  cron/                  时区感知的 cron 调度器（getNextRunTime / CronScheduler）
  config/                配置加载（走项目根 + 环境变量）
  cron-dream.ts          每晚做梦的独立入口（node dist/cron-dream.js）
bin/ov.js                命令行：search / add / pin / invalidate / delete / stats ...
consumers/
  openclaw-hook/         OpenClaw 侧碎片采集（读 OpenClaw 会话 SQLite → L4），含 macOS LaunchAgent 用法
  hermes-plugin/         Hermes 侧记忆插件（Provider 接口）+ post_llm_call 采集脚本
skills/                   给 Agent 看的操作手册（查询、dream loop 运维、架构/调优笔记）
ops/                      部署模板：LaunchAgent plist、每晚 3 点做梦的 cron 定义（占位符需替换）
scripts/                  运维脚本：提交检查、备份、去重、冒烟测试
tests/                    Jest 测试（456 用例）
```

## 快速开始

需要 **Node 24**（用到了内置 `node:sqlite` 和 `zlib.zstdDecompressSync`）。

```bash
npm ci            # 安装依赖（仓库根 .npmrc 设置了 legacy-peer-deps，见下）
npm run build     # tsc → dist/
npm test          # jest：49 套 / 456 用例
node bin/ov.js help
```

> 为什么有 `.npmrc legacy-peer-deps=true`：项目锁定 `apache-arrow@12`，而 `@lancedb/lancedb@0.10` 的 peerDependencies 声明 `>=13 <=17`。实际运行一直正常，保持原版本、按 legacy 规则安装即可。

## 配置

1. 环境变量（放 `.env` 或 `.env.dream`，两者都被 `.gitignore` 忽略）：

```ini
# 做梦用的 LLM（OpenAI 兼容）
LLM_BASE_URL=https://your-llm-endpoint/v1
LLM_API_KEY=sk-...
LLM_MODEL=your-model
# 可选：主模型失败时的回退
FALLBACK_LLM_BASE_URL=
FALLBACK_LLM_API_KEY=
FALLBACK_LLM_MODEL=

# 做梦结束后的飞书通知（走 OpenClaw gateway 的 message 工具；不用就留空）
OPENCLAW_GATEWAY_URL=http://127.0.0.1:18789
OPENCLAW_GATEWAY_TOKEN=
OPENCLAW_FEISHU_TARGET=

# 做梦参数（都有默认值）：DREAM_BATCH_SIZE / DREAM_MAX_DURATION_MIN /
# DREAM_RETRY_MAX_ATTEMPTS / DREAM_LOCK_FILE / DREAM_SCHEDULED_HOUR ...
```

2. `memory-config.json`（项目根，可选）：覆盖检索参数，如 `{"retrieval": {"mmrLambda": 0.8}}`。

3. 数据目录：`data/raw_fragments_db.lance`（首次运行自动创建，不入库）。备份换路径时可用 `storage.dataDir` 覆盖。

4. 环境变量覆盖（宿主无关）：`MEMORY_SYSTEM_ROOT`（仓库根，默认 `~/Project/memory-system`）、`OPENCLAW_AGENT_DB`（OpenClaw 会话库路径）、`MEMORY_SPEAKER_NAMES`（要从内容里剥掉的说话人前缀，逗号分隔）。

## 接入宿主 Agent

### OpenClaw

1. 把 `consumers/openclaw-hook/` 放到 `~/.openclaw/workspace/hooks/save-fragment`（或建软链），它每 5 秒轮询 OpenClaw 会话 SQLite，把新消息写成 L4 碎片。
2. 复制 `ops/com.xu.memory-hook.plist` 到 `~/Library/LaunchAgents/`，把 `YOUR_USER` / `YOUR_FEISHU_NAME` 换成自己的，`launchctl load` 加载（细节见 `consumers/openclaw-hook/HOOK.md`）。
3. 把 `skills/` 下需要的 skill 复制到 OpenClaw 的 skills 目录。

### Hermes

1. 把 `consumers/hermes-plugin/` 放到 `~/.hermes/plugins/daqiang`（或软链），配置 `memory.provider: daqiang`。
2. 在 Hermes 的 `hooks.post_llm_call` 里挂 `consumers/openclaw-hook/hermes-post-llm-call.sh`（stdin 传 hook payload，脚本写 L4）。

### 每晚做梦

- 方式 A：OpenClaw cron。模板 `ops/openclaw-cron-dream.json`，把 `<YOUR_FEISHU_OPEN_ID>`、`YOUR_USER` 换成自己的后导入。
- 方式 B：系统 cron / launchd，每天 03:00 执行：
  ```bash
  cd /path/to/memory-system && . ./.env.dream && node --max-old-space-size=4096 dist/cron-dream.js
  ```
- cron 表达式默认按 **Asia/Shanghai** 解释（`getNextRunTime(cron, from, timezone)` 可传其他时区）。

## 测试与 CI

- 本地：`npm test`（`TZ=UTC npm test` 也可以，测试不依赖宿主机时区）。
- GitHub Actions（`.github/workflows/ci.yml`）：ubuntu-latest + Node 24，跑 `npm ci` → `tsc --noEmit` → `npm run build` → `npm test` → hook 语法检查 → 插件 py_compile。每次运行把日志推到 `ci-logs` 分支存档（`git show origin/ci-logs:ci.log`）。

## 贡献

1. Fork → 新建分支 → 改代码/补测试
2. 开 PR，等 CI 绿（`main` 开了分支保护，PR 必须过 `check`）
3. 维护者 review 后合并

详细步骤和代码约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。

欢迎 PR：检索质量调优、dream 提示词改进、更多宿主适配（其他 Agent 框架/CLI）、文档。

## 隐私

仓库里不含任何人的真实记忆数据：`data/`、`DREAM_MEMORY.md`、`.env*`、运行日志都在 `.gitignore` 里；`ops/` 与文档中的路径/ID 都是占位符。

## License

MIT
