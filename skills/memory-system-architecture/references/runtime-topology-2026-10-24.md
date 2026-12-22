# 运行时拓扑与实测数据（2026-10-24 全量读码后核实）

> 本文纠正 SKILL.md「运维与诊断」章节里已过期的入口描述。
> SKILL.md 仍写着 `~/.openclaw/workspace/skills/daqiang-memory/cli.js`，那条链已断。

## 一、代码规模（实测，别再信 "~7000 行"）

`find src -name "*.ts" | xargs wc -l` → **10982 行 / 42 个文件**。最大的几个：

| 文件 | 行数 | 职责 |
|------|------|------|
| `src/system.ts` | 976 | Facade：装配所有 store、retrieve/saveFragment/dream 公开 API |
| `src/data/lancedb.ts` | 824 | 连接、建表、schema 迁移（不支持 ALTER，靠重建） |
| `src/dreaming/consolidate.ts` | 659 | LLM 四步整理：summarize/merge/contradiction/scoreBatch |
| `src/retrieval/hybrid.ts` | 632 | 四层漏斗检索 |
| `src/dreaming/dreamloop.ts` | 471 | 批处理循环、checkpoint、TTL、事件提取 |
| `src/data/profile.ts` | 460 | 画像 facet + stability |
| `src/data/memory-md.ts` | 440 | L1 DREAM_MEMORY.md 生成/同步 |
| `src/data/fragments.ts` | 385 | L4 碎片（含 SafetyModule 脱敏） |
| `src/retrieval/bm25.ts` | 356 | L1 专用 JS BM25 |
| `src/dreaming/llm.ts` | 336 | 走 OpenClaw gateway 18789 的 LLM 客户端 |

## 二、真实入口（能用的 vs 断的）

**能用**：`~/Project/memory-system/bin/ov.js` → `add` / `search [--trace]` / `stats`。
`cli.ts` 是源码版（需 ts-node），日常别用。

**已断**（2026-10-24 实测）：
- `~/.openclaw/workspace/skills/daqiang-memory` 是软链 → `~/Project/memory-system/skills/daqiang-memory`，**目标目录不存在**。同批断链：agent-browser、agnes-api、agnes-help、baidu-search、find-skills、skill-vetter、tavily-search。
- `~/.hermes/hermes-agent/plugins/memory/daqiang/` 不存在；`~/.hermes/config.yaml` 里 `memory.provider: daqiang` 指向无实现，属无效配置（Hermes 内建 memory 仍工作，不阻塞）。

## 三、两个守护进程

| LaunchAgent | 程序 | 状态（2026-10-24 实测） |
|-------------|------|------------------------|
| `com.xu.memory-hook` | `/opt/homebrew/bin/node ~/.openclaw/workspace/hooks/save-fragment/handler.js` | KeepAlive，正常运行 |
| `com.daqiang.memory-dream` | `/Users/edwin/.npm-global/bin/node .../dist/cron-dream.js` | **退出码 78，node 绝对路径已不存在** |

hook 侧除 OpenClaw sessions 外，还抓 Hermes：`hermes-backfill.mjs`、`hermes-post-llm-call.mjs`、`hermes-session-summary.mjs`，位点在 `last_processed_timestamp.json`（含 `hermes-backfill.checkpoint.json`）。

Dream 侧失效细节见 `daqiang-dream-loop` skill 的 `references/launchagent-exit-78.md`。

## 四、实测数据快照（2026-10-24，只读探针）

```
archived_memory     313
events               26
fragment_signals  11949
profiles              1
raw_fragments      11999   (undreamed=10, expired=0)
refined_memory      908
resources             0
session_summaries     3
skills                0
DREAM_MEMORY.md     54KB / 101 条
```

碎片时间跨度 2026-05-05 → 2026-10-24；agent 分布：hermes 11009 / openclaw 947 / unknown 33 / daqiang 5。
→ 主数据来源已从大强(openclaw)转移到 Hermes 侧。

**健康判定不能只看 undreamed**：本例 undreamed 只有 10（看着正常），但 dream 定时任务其实已死。日志 + 退出码才是真相。

## 五、探针脚本使用

```bash
# 只读，任意时机可跑
node ~/.hermes/skills/memory-system-architecture/scripts/db-stats.mjs
```

## 六、LanceDB 查询 API 坑（2026-10-24 踩到）

- `table.query().where(...)` 返回的是 **query builder**，**没有 `countRows()`**。
  报错：`TypeError: t.query(...).where(...).countRows is not a function`。
  正确做法：`.limit(N).toArray()` 后在 JS 里数。
- `countRows()` 只挂在 **table 对象**上（`await t.countRows()`）。
- **模块解析看脚本所在位置，不看 cwd**。把探针放 `/tmp` 跑必 `MODULE_NOT_FOUND: @lancedb/lancedb`。
  修法：`createRequire(path.join(projectDir,'package.json'))` 锚定，或把脚本放进项目目录内。

## 七、配置默认值（`src/config/index.ts`）

| 项 | 值 |
|----|-----|
| embedding | `bge-m3-mlx-4bit` @ `http://localhost:28789/v1`，1024 维 |
| llm | provider `openclaw` @ `http://localhost:18789` |
| retrieval | topK 10, vector 0.7 / keyword 0.3, mmrLambda 0.5 |
| dreaming | maxMemoryLines 200, scheduledHour 3, ttlDays 180 |
| 批处理 | `DREAM_BATCH_SIZE`(默认50) / `DREAM_BATCH_INTERVAL_SEC`(默认30) |

覆盖顺序：env → `~/.openclaw/memory-config.json` → `<项目>/memory-config.json`（deepMerge）。

## 八、读码讲架构的回答口径（大哥要的形态）

1. 一句话结论（它是什么、和主程序什么关系）
2. 分层金字塔 + 每层真实条数
3. 三条流水线：写(hook) / 炼(dream) / 读(检索)
4. 机制细节只挑有信息量的（打分、矛盾检测、TTL、回升、MMR 参数）
5. 实测数据佐证
6. **主动报发现的故障**，最后问要不要修 —— 不要只交一份介绍文档
