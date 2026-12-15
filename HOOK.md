---
name: save-fragment
description: "Save message fragments to Layer 4 (LanceDB) by polling OpenClaw's SQLite transcript_events"
metadata:
  {
    "openclaw": {
      "emoji": "💾",
      "events": ["message:received"],
      "requires": {}
    }
  }
---

# Save Fragment Hook

轮询 OpenClaw 的 SQLite 对话库，把新消息增量写入 Layer 4。

## 事件

- `message:received` - 仅用于确保 Hook 被加载、轮询已启动
- 实际触发是进程内的定时轮询（不是文件监听）

## 逻辑

1. 每 5 秒轮询 `openclaw-agent.sqlite` 的 `transcript_events` 表（只读打开）
2. `event_json` 是明文直接解析；`event_zstd` 用 `zlib.zstdDecompressSync` 解压
3. 按 timestamp 过滤增量（每个 session 记住上次处理位置）
4. user/assistant 消息分别过滤并单独存入 LanceDB（不做配对）
5. 去重：`SAVED_IDS`（内存，上限 50000 条，先进先出淘汰）+ LanceDB 查询（持久层）
6. 增量追踪：`last_processed_timestamp.json` 记录每个 session 的最新处理时间戳
7. 每 30 分钟额外跑一次全量补扫，防止漏事件

## 数据来源

- **数据库**：`/Users/edwin/.openclaw/agents/main/agent/openclaw-agent.sqlite`（表 `transcript_events`）
- **背景**：OpenClaw v2026.10.7 起 session 存储从 `sessions/*.jsonl` 换成 SQLite
- **增量**：只处理 `timestamp > 上次处理时间` 的消息
- **持久化**：`last_processed_timestamp.json`（重启后恢复）
- **依赖路径**：`memory-system` 读取自 `~/Project/memory-system`（`dist/index`）

## user 消息过滤（跳过）

- HEARTBEAT 探针
- Queued 消息
- 内部上下文消息（`<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>`）
- System 消息
- 中止消息
- 内存刷新消息
- JSON 元数据格式（含 `message_id` 的包裹）
- 空内容（长度 < 1）

## assistant 消息过滤（跳过）

- 空内容
- NO_REPLY
- HEARTBEAT_OK
- 超长垃圾（>5000字符且无中文/英文关键词）

## 存储字段

| 字段 | 说明 |
|------|------|
| id | `ex_ + sha256(timestamp + "|" + role + "|" + content)` |
| content | `USER: xxx` 或 `ASSISTANT: xxx` |
| embedding | 1024 维向量（EmbeddingService；失败时零向量兜底） |
| sessionId | session key |
| from | `user` / `assistant` |
| agent | `openclaw` |
| tags | `[]` |
| timestamp | 毫秒时间戳 |

## 做梦触发口径

- 触发方式：纯定时触发（由 `cron-dream` 控制，每天按 `DREAM_SCHEDULED_HOUR` 执行）
- 并发保护：`data/.dream_trigger_pending` 文件存在时禁止重复触发
- 状态语义：`running/failed` 保留文件，`completed` 由 `cron-dream` 写入后删除文件

## 去重机制

两层去重：
1. **内存层**：`SAVED_IDS` Set（上限 50000，超出按队列淘汰），进程内快速查重
2. **持久层**：写入前查 LanceDB（同一 id 已存在则跳过）

重启后：内存层丢失，持久层继续生效，增量继续。

## 增量追踪

- 文件：`/Users/edwin/.openclaw/workspace/hooks/save-fragment/last_processed_timestamp.json`
- 格式：`{ "<sessionId>": timestamp }`
- 旧版本用完整文件路径作 key，启动时自动迁移成 sessionId（迁移后会回写文件）
- 重启后自动恢复，继续增量处理

## 会话摘要（当前实际是跳过）

- 触发条件：距上一条消息 ≥1 小时、消息 ≥3 条、该 session 没生成过摘要（`summarized_sessions.json` 记录）
- 判定用的是**上一轮**活动时间：如果先写 `lastWriteTimestamp` 再判断，永远是「刚写过」，摘要永远不会触发
- `MemorySystem` 目前没有 `generateSessionSummary`，所以实际只会打印一次提示后跳过；要启用需先在 `src/system.ts` 实现该方法
- **不要 `ms.close()`**：`getMemorySystem()` 是全局单例，close 会把连接置空，之后 hook 的所有写入都 Not connected（提交 `f6a6b0a` 的教训）

## 故障排除

1. 检查 `last_processed_timestamp.json` 是否存在
2. 检查 memory-system 是否编译（`dist/index`）
3. 检查 EmbeddingService 是否正常（向量生成失败会用零向量兜底）
4. Layer4 查询：`node -e "const{createMemorySystem}=require('./dist/index');..."`
