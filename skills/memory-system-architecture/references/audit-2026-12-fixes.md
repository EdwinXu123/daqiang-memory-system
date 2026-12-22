# 全量审查后落地的修复（非 LanceDB 部分）

LanceDB schema/写路径的坑见 `lancedb-schema-troubleshooting.md`。这里是同一轮类审查里其余模块的教训，都已修复并有过测试。

## 检索

- **BM25 中文必须用二元组分词**。中文按单字切 + `minTermLength=2` 过滤 = 中文 token 全被丢掉：中文文档索引为空、中文查询直接返回空结果。正确做法是把连续中文切成相邻两字（记忆、忆系、系统），英文统一小写成词。
- **target_type 过滤要覆盖所有层**。L1 段落（MEMORY.md）、L3 归档、L4 碎片都没有 type 字段，只过滤 L2 等于没过滤：错类型的结果照旧混进结果。策略：按类型检索时跳过这三层（宁可少召回，不返回错类型）。
- **BM25 的 documents 与 insertionOrder 必须同步维护**：对已存在 id 调 `addDocument` 若不先 `documents.delete(id)`，旧词条的反向索引还挂着；`removeDocument` 不 splice `insertionOrder`，后续按位置取平均长度/IDF 就会错位。
- **IDF 重建单遍统计 df**：`rebuildInvertedIndex` 若对每个词再遍历全库数文档频率，复杂度是平方级；一次遍历 postings 统计完。
- **平均文档长度每次检索只算一次**，且长度为 0 时不能除（`NaN` 会让整个排序失效）。
- **embedding 失败不要把零向量存成查询向量**：`lastQueryEmbedding` 写零向量后，后续重排/MMR 会把「到原点距离」当相关性。失败就存 `[]` 并跳过向量检索。
- **L1 段落拼出的 Memory 要补 `layer: 1`**：缺了它，L1 段落的 id 会被当成 L4 碎片 id 写进召回信号，污染碎片统计。
- **typedQueries 为空要退回原查询**：意图分析返回空数组时若直接发给 embedding，等于拿空串检索。
- **同 id 多类型命中保留高分者**：按顺序覆盖会让后到的低分把高分顶掉。

## LLM 调用

- **输出被截断必须报错**。只看 `choices[0].message.content`、不看 `finish_reason === 'length'`（Anthropic 是 `stop_reason === 'max_tokens'`），会把半截 JSON 当完整结果用。
- `max_tokens` 别写死，默认 4000，用 `DREAM_LLM_MAX_TOKENS` 覆盖。

## Embedding

- **失败不要写零向量**。零向量进库等于这条记忆永远检索不到（和谁的相似度都是 0），而且失败项与正常项无法区分。`embedBatch` 失败重试一次，仍失败返回 `null`，调用方中止本轮而不是照写。
- **fetch 必须带超时**：`AbortSignal.timeout(30_000)`，否则服务假死时整条写入/检索链路无限挂住。
- **返回要校验维度与有限性**：长度不对或含 `NaN/Infinity` 的向量一律当失败，别写进库。
- **批量延迟按索引判断末条**：用 `indexOf(text)` 找最后一条时，重复文本会命中前面的下标 → 延迟加错位置、末条反而没等。

## 锁（dream lock）

- **抢过期锁必须是原子的**。「判断过期 → unlink → 重新创建」两个进程会互踩。用 `renameSync(lock, tmp)`：原子操作，只有一个进程成功；抢到后再核对内容是刚才判断过的那把锁，不是就放回。
- **释放要校验属主**：`payload.pid !== 自己` 就不动，否则会把别人正在跑的锁删掉。锁文件损坏（解析不出）时才按原行为清理。

## 做梦管线（dreamloop / consolidate）

- **绝不先截断内容再标已处理**：prompt 超预算时只取「能放下的前缀」处理，剩下的留到下一批；截断后 `markDreamed` 等于永久丢掉后半段。
- **处理失败必须 `markFailed`**：catch 里什么都不做，毒批次下一轮立即可取，每天卡在同一处。`markFailed` 后 `checkpoint` 不推进。
- **先写新记忆，再让旧说法失效**：`markInvalid` 在 `memoryStore.add` 之前执行时，新记忆若被查重跳过，事实就两头落空。把 `supersededToInvalidate` 收集起来，在本批 L2 写完（`eventLogger.l2Add` 之后）统一失效。
- **游标只前进**：两种模式（正常分页 / 反向补齐）轮换时，checkpoint 一律 `Math.max(lastProcessedTimestamp, lastFragment.timestamp)`；直接赋当前碎片时间戳会在补旧碎片时让游标回退。
- **consolidate 的判重要看清条件方向**：`kept.content !== mem.content` 这种条件会让「完全相同的内容」反而都保留，写反了就是永远不合并且永远不报错。
- **来源碎片不要 `.slice(0, 10)`**：被截掉的来源在 TTL 看来从未被引用，180 天后会被当垃圾删掉。
- **循环内只算一次条目 embedding**：同一条目多次 `embed()` 是纯浪费，还会放大服务抖动。
- **失败重试的冷却是指数的**：1/2/4/8 天，第 5 次才永久 `is_failed`。测试失败重试时记得 `resetDreamTags` 才有第三次机会。

## 数据层（event-store / profile / memory-md）

- **去重要全文精确匹配**：`content LIKE '前 80 字%'` 会把「开头相同、后面不同」的不同事件判成重复并静默丢弃。用 `content = escapeString(content)`，前缀只适合做粗筛。
- **`init()` 的 catch 只吞「表不存在」**：连接损坏、权限错误也吞掉就会静默重建成空表。用 `isTableNotFound` 判断，其他错误原样抛。
- **空表查询先短路**：Arrow 在 0 行表上带 where 扫描会报 `Cannot read empty range 0..0 from file`。`countRows() === 0` 直接返回空结果。
- **画像的 state 机要完整**：只插入 `provisional`、读取只认 `active`，画像就永远是空的。要有晋升（稳定性达标）、复活（`dropped` 来了新证据）、以及 prune 时排除 `pinned`（用户钉住的永不自动清理）。
- **`works with` 这类正则没有捕获组就别取 `m[1]`**：`m[1]` 是 undefined，`.trim()` 直接抛异常，整批画像提取失败。要么加捕获组要么取 `m[0]`。
- **MEMORY.md 用原子写**：临时文件 + `renameSync`；进程被杀时半截文件就是全部记忆的损失。
- **防抖保存的定时器回调要 try/catch，并暴露 `flush()`**：磁盘满（ENOSPC）时未捕获异常会让 node 退出；`system.close()` 前必须 flush，否则最后几秒的写入丢在定时器里。

## 定时任务（cron）

- **日与星期同时受限时按标准语义取 OR**（`0 0 13 * 5` = 13 号或周五），都写成 AND 会大幅少触发。
- **星期 7 = 周日**，别当成非法值。
- **timer 要 `unref()`**：否则一个短命 CLI 也因为定时器不退出。
- **delay 要夹上限**：`setTimeout` 传入超过 2^31-1 ms 会立刻触发，长周期任务变成忙循环。

## 安全（脱敏）

- **密钥正则要覆盖真实格式**：`sk-` 只认字母数字会漏掉带 `-` 的新格式；补齐 GitHub `gh[pousr]_`/`github_pat_`、Slack `xox*`、Google `AIza`、JWT `eyJ…`、`Basic` 头、`rediss://`/`amqp://` 连接串、PEM 私钥。宁可多脱一点，漏一个就是明文落盘。

## 维护（optimize）

- **自动维护不能删「未验证」文件、也不该只按当前时刻清版本**：gateway 在线时维护也在跑，正在写的表会被当历史版本清掉。`cleanupOlderThan` 用 7 天前，`deleteUnverified: false`。
- **运维脚本默认不能执行破坏性操作**：默认 dry-run，显式参数才真删/真 compact。

## 其它

- **模型输出拼路径前必须净化**：技能名会变成目录名，`../..`、`/`、空字节都可能写出到目标目录之外。净化后再 `path.resolve` 核对仍在根目录内（双保险）。
- **`sourceFragments` 要用模型给的真实来源**：按下标 `entry i ↔ fragment i` 硬配是张冠李戴（N 条碎片通常产出 M≠N 条记忆）。条数对不上时宁可为空。
  - 修这条时的二次事故：在 `const entries = parsed.entries.map(...)` 的回调里写了 `entries.length` —— 变量还在初始化中，TDZ 直接抛 `Cannot access 'entries' before initialization`，每批做梦全失败（日志只显示「本批处理失败」）。要比较就比 `parsed.entries.length`。教训：修一行代码前先看它在什么作用域里；回归测试要覆盖「模型没给 sourceIds」这条真实路径。
- **检查失效记忆用 `invalidAt > 0`，不是 `IS NOT NULL`**：有效记忆的 `invalidAt` 是 0，`IS NOT NULL` 会命中全库。读 embedding 同理：LanceDB 返回的是 Arrow `Vector`（只有 `get(i)`/`length`），`e[0]` 恒为 undefined，算余弦相似度前先 `get(i)` 转成普通数组。
- **`isConversationLog` 要认 `[对话流水账]` 前缀**：summarize prompt 产出的这类摘要不是可失效的事实，只认 `USER:`/`ASSISTANT:` 会漏。
- **备份脚本 `--keep` 缺值**：`parseInt(undefined)` = NaN，`slice(NaN)` 会把所有备份删光。参数缺失就报错退出。
- **id 拼 SQL 必须转义**：`getById` 之类的查询也要 `escapeString(id)`，别只在写路径上做。
- **CLI 的参数错误要走 finally**：`process.exit(1)` 直接结束时，`system.close()` 不会执行（连接与定时器不释放）。抛错/设 exitCode 让 finally 跑完。

## L4 碎片查询与游标

- **JS Query API 没有 ORDER BY**：要「最老的 N 条」用两段式 —— `where(filter).select(["id","timestamp"])` → JS 排序截断 → `where("id IN (...)")` 回表取整行。实测 35ms → 20ms，且回表只有 N 行；碎片越多差距越大。纯计数只投影 id。
- **时间游标 `>=` 而不是 `>`**：同一毫秒的碎片被批截断时，`>` 会永久跳过剩下的。重复取到的已处理碎片本来就被 `is_dreamed` 过滤；DreamLoop 另用本轮 `attemptedIds` 防同批死循环（跨轮仍重试，避免一条卡死的碎片把游标永远钉住）。
- 按 id 拼 SQL 一律 `escapeString(id)`（markDreamed/markFailed/markExpired/getById/delete…）。
- **`checkpoint.save` 原子写**：tmp + rename。看门狗 `exit(2)` 或断电时直接覆盖写会留下半截 JSON，下次 load 解析失败 = 整轮进度全丢。

## L4 重复碎片清理

- **先查原因再定删除口径**。同内容不等于重复：短消息（「重启」「Continue」「continue」）天然大量重复。真重复 = 同一 session + 同内容 + 时间接近（1 小时内）；只按内容分组会把正常对话当垃圾删掉。
- **旧 hook 用 `Date.now()` 兜底时间戳**会造出「同一条消息、不同 id」的重复行；判断有没有在恶化看最近 24h 新增，不看总量。
- **删除前排除仍被引用的 id**：L2 的 `sourceFragments`、L3 来源引用指向它时跳过，否则删碎片等于弄断溯源。
- **id 在表里不唯一**：LanceDB 不强制主键唯一，按 N 个 id 删除实际可能删掉更多行（实测 470 个 id 删了 531 行）。所以删前 `cp -Rp` 整库备份，删除只走 `deleteByIds`，删后拿备份对账（剩余重复数、断链数应与备份一致）。
- **断链引用只统计不清理**：`update` 不支持数组列，清引用只能 delete + add（换 id、有丢数据风险）。在 `ov stats` 输出 `danglingSourceRefs` 提示即可。判断是历史遗留还是本次误删，用备份对账：备份里同样缺失 = 历史遗留。

## Hook（save-fragment）

- **会话摘要的「≥1 小时无消息」必须用上一轮活动时间判定**：先 `lastWriteTimestamp.set(now)` 再判断，永远是「刚写过」，摘要永不触发。
- **不要 close `getMemorySystem()` 的单例**：关闭会把连接置空，之后 hook 里所有写入都 `Not connected`。
- **hook 是独立的 LaunchAgent（`com.xu.memory-hook`），不属于网关**：重启 OpenClaw 网关不会让 hook 加载新代码，要单独 `launchctl kickstart -k gui/$(id -u)/com.xu.memory-hook`；日志在 `~/.openclaw/logs/memory-hook.err.log`。
- **写入失败别用零向量/默认值占位**：hook 曾 catch 住 embedding 失败写全零向量入库。写入路径的失败策略必须与核心库一致（抛错或跳过），审查时把 core / hook / plugin 三处调用方一起过。
- **存库失败就不推进游标**：先推进时间戳再存，存失败的那些碎片永远漏采。正确做法：本轮有失败就不写新游标（下轮重读），已存的靠 id 去重不会重复。
- **游标文件原子写**（tmp + rename）：进程被杀时半截 JSON 解析失败，要么回退重扫要么直接报错卡死。
- **先量成本再优化**：看起来是「每轮全表聚合」的地方先拿真实行数试一下（几千行是毫秒级），不是瓶颈就别改，改了只增加延迟和出错面。
- **常驻脚本只留一个驱动循环**：同一个脚本里既启动时 poll 又挂 `setInterval`，两路会抢同一游标/缓存。

## Hermes 插件（daqiang，`~/.hermes/plugins/daqiang/__init__.py`）

- **子进程包装函数失败必须返回 `None`/抛错，绝不能返回空串**：返回空串时上层「失败就重试」是死代码，工具还会向模型回 `ok: true`（假成功）。非零退出码也算失败，并把 stderr 前 200 字带回去。
- **截断要留痕迹**：内容被截到上限时加 `…[已截断]` 标记并 `logger.warning`，否则模型以为拿到的是全文。
- **shutdown 超时不要置空线程引用**：writer 线程 join 超时后若把引用置 `None`，下次 initialize 会再起一个线程抢同一个队列。保留引用、告警即可。
- **本地验证不用起网关**：`PYTHONPATH=~/.hermes/hermes-agent:~/.hermes/plugins <网关同款 python> -c 'import daqiang'`，monkeypatch `subprocess.run` / `_run_cli` 就能断言「非零退出码 → None」「CLI 失败时 ok=false」「超长带截断标记」。
- **插件曾直接写 L2，已移除**：旧 `sync_turn` 把一轮拼成 `USER: … ASSISTANT: …` 交给 `ov add`，落的是 L2（score=5、type=memory、sourceFragments 为空），完全绕过做梦（不摘要、不评分、不合并、不去重），并挤占 L2 硬上限。现在 `sync_turn` 是空实现，L2 只能由做梦产生。清理存量时识别这类条目：sourceFragments 为空 + score 恒为 5 + 内容是整段 USER/ASSISTANT。
- **L4 里 agent=hermes 的碎片来自 post_llm_call 钩子，不是插件**：`hermes-post-llm-call.mjs` 每轮写 USER/ASSISTANT 两条；id 前缀有两种（历史 `ex_…` 与 UUID）是不同时期实现的产物，不代表两条独立通路。排查「谁在写碎片」先看 `~/.hermes/config.yaml` 的 `hooks:` 和 `save-fragment/hermes-*.mjs`，别只看插件。
- **过滤规则两边要对齐，现在共用 `filters.js`**：OpenClaw hook 与 Hermes 钩子都 require 同一份实现（心跳/NO_REPLY 精确匹配、后台任务通知、超长无断词垃圾、同批去重），且按单条消息判定而不是整轮。曾因两边各写一套：一边 `HEARTBEAT_OK` 子串误杀正常回答，一边的超长垃圾条件几乎永不命中。审「碎片为什么脏 / 为什么少了」时先看这个文件。
- **插件改动要重启 Hermes 网关才生效**，且必须从会话外部重启（会话内重启会把自己一起杀掉）；hook 则是另一个 LaunchAgent，两边各自重启。

## 验证标准

每处修复配测试；关键几处（BM25、target_type、锁）把修复临时撤掉跑一遍，确认测试会红。永远绿的测试不算验证。

改完必须三关全绿才提交：`npx tsc --noEmit -p tsconfig.json`、全量 `npx jest`、`npm run build`。锁定旧（错误）行为的测试要改成断言正确行为，而不是为了让套件变绿去迁就 bug。
