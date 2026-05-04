---
name: save-fragment
description: "Save message fragments to Layer 4 (LanceDB) by monitoring session files with fs.watch"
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

实时监听 sessions 目录，文件变化时解析消息并增量保存到 Layer 4。

## 事件

- `fs.watch` - 监听 sessions 目录，文件变化触发（主触发）
- `message:received` - 仅用于确保 Hook 被加载、监听器已初始化

## 逻辑

1. `fs.watch` 监听 sessions 目录下所有 `.jsonl` 文件变化
2. 防抖 500ms（同一文件）
3. 读取**整个** session 文件，按 timestamp 过滤增量
4. user/assistant 消息分别过滤并单独存入 LanceDB（不做配对）
5. 去重：SAVED_IDS（内存）+ LanceDB 查询（持久层）
6. 增量追踪：`last_processed_timestamp.json` 记录每个文件的最新处理时间戳

## 数据来源

- **路径**：`/Users/edwin/.openclaw/agents/main/sessions/*.jsonl`
- **增量**：只处理 `timestamp > 上次处理时间` 的消息
- **持久化**：`last_processed_timestamp.json`（重启后恢复）
- **依赖路径**：`memory-system` 读取自 `/Users/edwin/memory-system`（skill 目录的兄弟目录）

## user 消息过滤（跳过）

- HEARTBEAT 探针
- Queued 消息
- 内部上下文消息（`<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>`）
- System 消息
- 中止消息
- 内存刷新消息
- JSON 元数据格式
- 空内容（长度 < 1）

## assistant 消息过滤（跳过）

- 空内容
- NO_REPLY
- HEARTBEAT_OK
- 超长垃圾（>5000字符且无中文/英文关键词）

## 存储字段

| 字段 | 说明 |
|------|------|
| id | `ex_ + sha256(timestamp + role + content)` |
| content | `USER: xxx` 或 `ASSISTANT: xxx` |
| embedding | 1024 维向量（EmbeddingService） |
| sessionId | session key |
| from | `user` / `assistant` |
| timestamp | 毫秒时间戳 |
| tags | `[]` |

## 做梦触发口径

- 触发方式：纯定时触发（由 `cron-dream` 控制，每天按 `DREAM_SCHEDULED_HOUR` 执行）
- 并发保护：`data/.dream_trigger_pending` 文件存在时禁止重复触发
- 状态语义：`running/failed` 保留文件，`completed` 由 `cron-dream` 写入后删除文件

## 去重机制

两层去重：
1. **内存层**：`SAVED_IDS` Set，进程内快速查重
2. **持久层**：写入前查 LanceDB（同一 id 已存在则跳过）

重启后：内存层丢失，持久层继续生效，增量继续。

## 增量追踪

- 文件：`/Users/edwin/.openclaw/workspace/hooks/save-fragment/last_processed_timestamp.json`
- 格式：`{ "sessionId.jsonl": timestamp }`
- 重启后自动恢复，继续增量处理
- 注意：当前 key 实际使用完整文件路径（不是仅 `sessionId.jsonl`）

## 故障排除

1. 检查 `last_processed_timestamp.json` 是否存在
2. 检查 memory-system 是否编译（`dist/index`）
3. 检查 EmbeddingService 是否正常（向量生成失败会用零向量兜底）
4. Layer4 查询：`node -e "const{createMemorySystem}=require('./dist/index');..."`
