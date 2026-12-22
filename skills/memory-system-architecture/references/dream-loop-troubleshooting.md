# Dream Loop troubleshooting

## 触发

Dream Loop 没记住东西：碎片累积没处理，或「昨晚的对话今天搜不到」。

**先分清两种失败**：

| 类型 | 表现 | 去哪看 |
|---|---|---|
| 跑都没跑 | 当天没有 `dream_events_YYYYMMDD.csv`，或没有 `process_end` | `ls -t ~/Project/memory-system/data/dream_events_*.csv \| head -1` |
| 跑了但产出 0（静默失败） | CSV 里 `exit code 0`，但 `batch_end ... processed N → added 0` | 同一份 CSV + oMLX 日志（见下节） |

**判断 dream 有没有跑，只看 `data/dream_events_YYYYMMDD.csv`**，不要看 `data/cron.log`（早就不写了）或 `launchctl list`（plist 是死配置，指向不存在的 node 路径）。真实触发是大强的定时会话执行 `node dist/cron-dream.js`。

## 静默失败：跑了、exit 0、却产出 0 条（最贵的一种）

单看退出码会误判成「一切正常」。判据在事件 CSV 里：

```bash
cd ~/Project/memory-system/data
for f in dream_events_2026*.csv; do
  printf "%s " $(basename $f .csv | sed 's/dream_events_//')
  grep -h "batch_end" $f | grep -oE "processed [0-9]+ → added [0-9]+" | tr '\n' ' '; echo
done | tail -14                                  # 找出 added 0 的日子
grep -h "consolidate_summarize" dream_events_2026*.csv | grep -c "output=0"   # 批次级失败次数
```

`processed 23 → added 0` + `exit code 0` = 碎片被烧掉了，记忆一条没进 L2。

### 根因：模型吐的 JSON 崩了，代码照样把碎片标成已处理

链路上三件事叠在一起才变静默：

1. LLM 返回的 JSON 结构错位（4B 模型在 7K+ token prompt 下常见：括号不配对、条目里塞进数组、`]` 位置错乱）
2. `Consolidate.parseMemoryEntries` → `parseJson` 严格 `JSON.parse` 失败，正则兜底也捞不出来 → 返回 `entries = []`（HTTP 200，`finish_reason=stop`，看起来完美）
3. `DreamLoop` 的 `markDreamed(uniqueProcessedIds)` **不检查产出条数**就执行 → 这批碎片永久 `is_dreamed=true`，下次做梦不会再取

所以「今天记忆少了」永远不是先怀疑模型太笨，而是先看产出条数。

### 拿到模型原始输出的唯一可靠位置

oMLX 在 TRACE 级把完整请求体和生成原文写进 `~/.omlx/logs/server.log`（请求 id 一行 `generated text:`，正文在后续行）：

```bash
# 找当次请求的 id
grep "Incoming POST /v1/chat/completions" ~/.omlx/logs/server.log | grep "$LLM_MODEL" | tail -1 | cut -c1-200
# 看 finish_reason 与 token 数（length = 截断，stop = 模型自认为写完了）
grep "finished:" ~/.omlx/logs/server.log | tail -5
# 看原文（多行，用 sed 按行号范围取）
grep -n "generated text:" ~/.omlx/logs/server.log | tail -1
```

`finish=stop` 但解析出 0 条 = 生成格式坏了，**不是被截断**。这与 `max_tokens` 不够（`finish=length`）是两种完全不同的修法，别看反。

### 修法（1、2 已落地；改 consolidate/dreamloop 时照此维护）

1. **已落地：产出 0 条不 markDreamed** —— `dreamloop.ts` 零产出守卫：consolidate 结果为空时 `fragmentStore.markFailed` + 记 `zero_output` 事件后 `continue`，不标 `is_dreamed`，下轮重试。
2. **已落地：JSON 容错 + 解析失败重试** —— `consolidate.ts` 严格 `JSON.parse` 失败后先 `extractBalancedBlocks` 捞配对括号块救回有效条目（4B 模型在长 prompt 下常吐括号错乱的流）；`summarizeFragments` 对零产出/解析失败重试（≤2 次，重试 prompt 加固）。
3. **按字符切批（未做，仍推荐）**：`DREAM_BATCH_SIZE` 管条数不管长度，23 条碎片就能拼出 7K–14K token。按「每批 ≤6000 字符」切，比按条数切稳得多。
4. 换更大模型**不是**首选：格式崩坏与模型大小只弱相关，先修容错。要换模型必须先按 `omlx-model-deployment/references/model-pool-triage-and-ab-testing.md` 重放真实 prompt 比合规率。

### 判断「丢了多少」的口径

```bash
# 累计碎片 vs 产出条目 vs 失败次数（数据支撑结论，别凭感觉说「最近不太行」）
grep -h "consolidate_summarize" dream_events_2026*.csv | grep -oE "input=[0-9]+ → output=[0-9]+" \
 | awk -F'[= >]' '{i+=$2; o+=$5; if($2>0 && $5==0) z++} END {print "碎片:",i," 产出:",o," 零产出批次:",z}'
```

## 其它常见问题

### 碎片累积

undreamed 碎片超过 50 条 = 中断超过一天。手动跑：`cd ~/Project/memory-system && node dist/cron-dream.js`。

### 锁不释放 / 进程挂一夜

看 `DREAM_MAX_RUNTIME_MIN`（默认 50）看门狗有没有生效，`exit(2)` 后锁由 exit 钩子释放；提前退出保留 checkpoint，下次续传。

### 服务侧前置条件

dream 依赖 oMLX（`localhost:28789`）活着：LLM 摘要与 bge-m3 向量化都走它。模型加载失败（507）或内存池满会表现成批次卡住，先查 `~/.omlx/logs/server.log` 里有没有 `507: Cannot`，再谈代码。
