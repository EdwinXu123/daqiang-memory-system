# Dream Loop 到底跑没跑：判定模型（2026-10-24 纠错）

> **本文覆盖 `launchagent-exit-78.md` 的结论**。那份文件把"launchd 退出码 78 + 日志 0 字节"读成"dream 停摆"，
> 是错的，已被大哥当场打回。78 只是**触发器**坏了，**业务层一直在跑**。

## 一句话

**业务层看 `data/dream_events_YYYYMMDD.csv`，触发器层看 `launchctl`/plist。两层互不相干，混着看就误报。**

## 铁证（2026-10-24 现场）

`com.daqiang.memory-dream` 的 launchd 任务：退出码 78、`runs = 1`、`ProgramArguments[0]` 指向不存在的
`/Users/edwin/.npm-global/bin/node`（该 bin 目录里只有 bun / pnpm / openclaw / gitnexus / hyperframes，**没有 node**）。
看上去死透了。

但同时，`data/dream_events_*.csv` 里 `process_start` 记录：

```
10-20 03:00:14   10-21 03:00:11   10-22 03:00:12
10-23 03:00:08   10-24 03:00:39    ← 每天准点，一天没落
10-24 08:24:30 / 08:52:38 / 08:59:08   ← 当天大强修东西时手动补跑 3 次
2026-10-24 09:02:18,process_end,,,exit code 0
```

同一天 L4 只剩 10 条 undreamed。系统是健康的。

## 真正的触发器

**大强的定时会话**：openclaw 定时唤醒大强 agent → 它 exec `node dist/cron-dream.js`。
验证方法（任选）：

```bash
# A. 找当天 3 点前后被写过的 session
cd ~/.openclaw/agents/main/sessions
find . -maxdepth 1 -name "*.jsonl" -newermt "2026-10-24 02:58" ! -newermt "2026-10-24 03:10"

# B. 看那个 session 里有没有 cron-dream
grep -c "cron-dream" <上面找到的 session>.jsonl      # 本例 = 10

# C. gateway 日志里 3 点那一串 LLM 调用，就是 dream 通过 gateway 调的
grep "2026-10-24T03:" ~/Library/Logs/openclaw/gateway.log | head
```

启动时刻带 8–39 秒延迟（本例 03:00:08～03:00:39），正是"agent 被唤醒后再 exec"的特征；
如果是 launchd 直接 exec，延迟应在 1 秒内。**可以用这个延迟特征反推触发器类型。**

## 误判路径（照这个顺序走必错）

```
launchctl 看到 78  →  memory-dream.log 0 字节  →  cron.log 停在 8/16  →  断定"做梦废了"
```

三步全在触发器层，**一步都没碰 dream_events CSV**。而且第 3 步尤其不能当证据：
换触发器之后 cron-dream.js 不再被调用，`data/cron.log` 自然静默停更。

`DREAM_MEMORY.md` 的更新时间同样不能当证据——hook 进程（`handler.js`）初始化 MemoryMD 时会 `syncFromLayer2()` 重写它，天天更新可能全是 hook 干的。

## 判定流程

```
1. grep process_start data/dream_events_*.csv（最近 3 天）
   ├── 有记录 → dream 活着。launchd 78 / 空日志 / cron.log 停更 = 残留配置问题，不是故障
   │            要不要清理死 plist 单独问大哥（删改需许可）
   └── 无记录 → 才查触发器：定时会话还在吗？plist 路径对吗？dist 编译了吗？
2. 看 process_end 的 exit code：0=成功；没有 process_end=中途被杀/超时
3. 看 undreamed：<10 正常；10–50 警告；>50 危险
```

一键只读体检：`scripts/dream-health.sh`

## 附带踩到的查询坑

| 坑 | 正确做法 |
|----|----------|
| `require('@lancedb/lancedb')` 在 `/tmp` 下报 `Cannot find module` | 依赖按 cwd 解析。`cd ~/Project/memory-system` 后再跑，或把脚本文件放进项目目录 |
| `table.query().where(...).countRows()` → `is not a function` | `countRows()` 只在 table 上。过滤后 `.toArray()` 自己数；总行数用 `table.countRows()` |
| `timeout 60 grep ...` 在 macOS 静默失效 | 系统自带没有 `timeout`（coreutils 才有）。**空输出等于"命令没跑"，不是"没找到"**。关键否证换裸命令重跑，或看 exit code |
| 打印所有表行数 | `for n of await db.tableNames() { (await db.openTable(n)).countRows() }` |

## 数据坐标（2026-10-24 快照，会变）

`raw_fragments` 11999 / `refined_memory` 908 / `archived_memory` 313 /
`fragment_signals` 11949 / `profiles` 1 / `events` 26 / `session_summaries` 3 /
`resources` 0 / `skills` 0
