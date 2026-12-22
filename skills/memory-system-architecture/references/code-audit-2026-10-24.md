# 大强记忆系统代码审计（2026-10-24）

范围：`~/Project/memory-system/src` 全部 44 个 .ts、10982 行。承接 `code-audit-2026-07-16.md`（那份的 7 项修复仍有效）。
本次分两段：先修 8 处实际故障（已上线验证），再做一轮结构性问题排查（未修，待排期）。

---

## 一、本轮已修复并验证

| # | 问题 | 根因 | 修法 | 验证 |
|---|------|------|------|------|
| 1 | `ov.js` 跑完不退出，必须 Ctrl+C | 结尾从不调 `system.close()`，LanceDB 连接 + cron 定时器不释放 | `finally` 里 `await system.close()`，`process.exit(1)`→`process.exitCode=1` | stats 3.07s / search 13s，exit 0，无残留进程 |
| 2 | `retrieve(query, 10)` 返回 41 条，limit 失效 | `system.ts:371` 返回 `results`（MMR 前的全量），`reranked` 算完丢弃 | 改成 `reranked.map(...)` | 41 → 10 条 |
| 3 | 搜索结果前 3 名是无关内容 | `mmrLambda=0.5` 多样性权重过高 | 建 `memory-config.json` 设 `0.8` | 对照实验：lambda 0.3/0.5 前 3 名全是垃圾；0.8 只剩 1 条且第 2 名即正解 |
| 4 | L2 反复出现「无法提炼有效内容」「No information to extract」记忆，删了又长 | `promoteFragmentFromLayer4()` 无质量校验，把模型拒绝提炼的回复当记忆写库 | 新增 `REFUSAL_PATTERN` + 失败 `markFailed()` + `hybrid.ts` 补 `isFailed` 字段 | 日志出现「路B 跳过晋级」，垃圾归零 |
| 5 | L2/L3 大量记忆内容是裸 JSON（`{"core_info": "..."}`） | 写入端不解析模型输出的 JSON 外壳 | 新增导出函数 `unwrapJsonText()`（`system.ts`），在 `promoteFragmentFromLayer4()` 和 `restoreFromLayer3()` 两处剥壳 | 12 单元用例全过；剥壳日志实测生效 |
| 6 | 清完 L2 壳，搜索后壳又回来 | `restoreFromLayer3()` 原样搬运归档 content，而 `archived_memory` 里存着 81 条壳 | 同上，回流时也剥壳 + 清洗归档层 | L3 壳 81 → 11，L2 壳 170 → 7，不再回涨 |
| 7 | LaunchAgent `com.daqiang.memory-dream` 是死配置 | ProgramArguments 指向不存在的 `/Users/edwin/.npm-global/bin/node`（该 bin 下只有 bun/pnpm/openclaw），`runs=1, exit=78` | 改名 `.plist.bak.deadref` + `launchctl bootout` | `launchctl list` 已无该项 |
| 8 | `~/.openclaw/workspace/skills/daqiang-memory` 断链 | 软链指向的 `Project/memory-system/skills/` 8/11 已被归档 | 删软链，知识并入 `memory-system-architecture` skill | — |

**累计清洗 236 个 JSON 壳**（L2 160+3+3，L3 70），备份在 `data/json_shell_backup_*.json`、`data/*_junk_backup_*.json`。

配套脚本（默认只报告，加 `--delete`/`--apply` 才动手，均自动备份）：

```bash
node scripts/cleanup-junk.js [--delete]            # L2 垃圾记忆
node scripts/cleanup-test-fragments.js [--delete]  # L4 测试碎片（垃圾源头）
node scripts/cleanup-json-shell.js [--l3] [--apply]# JSON 壳：默认 L2，--l3 处理归档层
node scripts/test-unwrap-json.js                   # 剥壳函数 12 单元用例
```

---

## 二、未修的结构性问题（按严重度）

### 🟡 P1 — 做梦进程可能永久挂死并占锁

`dreamloop.ts:170` 的 `while (true)`：`getUndreamed()` 抛错时只做「打印 + sleep(batchIntervalMs) + continue」，**无重试上限、无总时长保护**。`cron-dream.ts` 里也没有任何 setTimeout/kill 兜底。

持续故障（磁盘满、表锁冲突）下进程会挂一整夜，且一直持有 `.dream_process.lock` → 之后每天 `isDreamProcessRunning()` 都拒绝启动 → **做梦静默停摆无人知**。

旁证：2026-10-22、10-23 的做梦曾因孙进程被 SIGKILL 静默失败（session 摘要里留有记录）。

建议：连续失败 N 次退出 + 循环总时长上限；cron-dream 加硬超时自杀。

### 🟡 P2 — L2 只进不出，会无限膨胀

`pruner.ts:8` 注释写明「旧 L2 记忆不做任何修剪（不删不降级）」；`dreamloop.ts` 的 `totalDemoted` 初始化为 0 后**从未被赋值**，`DreamResult.demoted` 永远是假的。

实测：一天内 L2 从 908 → 999（+91），按此速一年 3 万+。L3 里的 308 条主要是 `MemoryMDStore` 从 L1 挤出时写入的，不是 L2 降级来的。

建议：让 pruner 真正把低分老记忆降级到 L3（机制现成：`archiveStore` 已注入 DreamLoop 但未使用）。

### 🟡 P3 — 每存一条记忆就全量重建热缓存

`memory-store.ts:233,247` 的 `add()` 里 `await this.syncToLayer1()` → `memory-md.syncFromLayer2()` → `getAll()` 捞全表 999 条 + 排序 + 重写 54KB 的 `DREAM_MEMORY.md`。

一批 50 碎片新增 10 条记忆 = 10 次全量加载 + 10 次全量写盘。数据越大越慢，典型「越用越卡」。

注意：`memory-md` 只有 `save()` 有 5 秒防抖（`SAVE_DEBOUNCE_MS`），`syncFromLayer2()` 的读取与排序**每次都真跑**。

建议：`add()` 里改为标记 dirty，一批结束（`batchEnd`）统一 sync 一次。

### 🟢 P4 — 47 处数据库写入零并发冲突处理

`hook` 进程（抓碎片）与 `dream` 进程（整理）会同时写同批表。LanceDB 乐观并发，冲突直接报错，`src/data/` 里 grep 不到任何 retry/backoff。

疑似是「删掉的垃圾过一会又回来」的机制之一：某进程基于旧快照写回。清理数据时若 hook 正在写，删除可能不彻底——**建议大批量删除前先停 hook**。

### 🟢 P5 — 关闭进程时不 flush 热缓存

`MemorySystem.close()` 停 cron、关 DreamLoop、关 DB，但没有 flush `memory-md` 的防抖待存内容。影响小（L1 是 L2 视图，下次启动会重同步），但退出时正处防抖窗口就白写。

### 🟢 P6 — skill-extractor.ts 是死代码

335 行，全项目**无任何调用点**。内里硬编码 `outputDir: "/Users/edwin/Project/memory-system/skills"`（该目录已不存在），靠 `:314` 的 `mkdirSync` 自建。死代码本身无害但会误导排查——曾让人误以为 skills 目录是它删的。

### 🟢 P7 — 召回信号 fire-and-forget

`system.ts:426` 的 `signalStore.addBatch(...).catch(...)` 不 await，进程恰好退出就丢这次召回计数。影响极小。

### 🟢 P8 — 两个触发器盯着同一个时间点

`MemorySystem` 构造时按 `.env` 的 `DREAM_SCHEDULED_MODE=on` 注册进程内 CronScheduler（每天 3 点），而大强的定时会话也在 3 点 exec `cron-dream.js`。有进程锁兜底不会双跑，但排查时多一层迷惑。

---

## 三、验证配方（复查这些结论时直接跑）

```bash
# 做梦到底跑没跑 —— 看这个，不看 cron.log / launchctl
ls -t data/dream_events_*.csv | head -1 | xargs grep process_start | tail -5

# L2 壳数 / 垃圾数 / L3 壳数
node scripts/cleanup-json-shell.js        | grep "L2 总数"
node scripts/cleanup-json-shell.js --l3   | grep "L2 总数"
node scripts/cleanup-junk.js              | grep "L2 总数"

# 表行数一览
node -e "const l=require('@lancedb/lancedb');(async()=>{const db=await l.connect(process.env.HOME+'/Project/memory-system/data/raw_fragments_db.lance');for(const n of await db.tableNames()){const t=await db.openTable(n);console.log(n,await t.countRows())}})()"
```
