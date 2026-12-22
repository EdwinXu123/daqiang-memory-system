# Hook 状态诊断（2026-08-24）

## 问题：Hook 未持久运行

### 现象
- OpenClaw Gateway 显示 hook 状态为 `✓ ready`
- 但实际的 `handler.js` 进程没有持久运行
- 手动启动后会处理数据，但进程很快退出

### 根因分析

OpenClaw 的 Hook 系统有两种模式：

1. **事件触发模式**：Gateway 在特定事件（如 `message:received`）时调用 hook handler
2. **持续监听模式**：hook 作为独立进程持续运行

`save-fragment` hook 设计为**持续监听模式**，需要自己维护 `fs.watchFile` 循环。

### 当前状态（2026-08-24 20:35）

```bash
# Hook 进程
ps aux | grep "handler.js"
# ✅ 运行中 (PID 91324)

# 最后处理时间
cat ~/.openclaw/workspace/hooks/save-fragment/last_processed_timestamp.json
# ✅ 已更新到 20:30:29

# 数据库状态
raw_fragments: 211 条
refined_memory: 104 条
```

### 解决方案

**方案 A：系统级守护进程（推荐）**

创建 LaunchAgent plist：
```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.openclaw.save-fragment</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/Users/edwin/.openclaw/workspace/hooks/save-fragment/handler.js</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/Users/edwin/Library/Logs/openclaw/save-fragment.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/edwin/Library/Logs/openclaw/save-fragment.error.log</string>
</dict>
</plist>
```

然后：
```bash
launchctl load ~/Library/LaunchAgents/com.openclaw.save-fragment.plist
```

**方案 B：手动启动（临时）**

```bash
cd ~/.openclaw/workspace/hooks/save-fragment && node handler.js &
```

### 检查清单

| 检查项 | 命令 | 期望结果 |
|--------|------|----------|
| Hook 进程 | `ps aux | grep handler.js` | 有 node 进程 |
| 最后时间戳 | `cat last_processed_timestamp.json` | 时间接近当前 |
| 碎片数量 | `node -e "..."` | raw_fragments > 0 |
| 数据库正常 | `npx jest` | 17/17 通过 |

### 日志位置

- 标准输出：`/tmp/save-fragment.log`（如果有重定向）
- 标准错误：终端或 LaunchAgent log
- Gateway 日志：`~/.openclaw/logs/gateway.log`

### 问题排查

如果 hook 不工作：

1. 检查文件权限：
```bash
ls -la ~/.openclaw/workspace/hooks/save-fragment/
chmod +x handler.js
```

2. 检查依赖：
```bash
cd ~/Project/memory-system && npm run build
```

3. 手动测试：
```bash
cd ~/.openclaw/workspace/hooks/save-fragment && node handler.js
# 应该看到：
# [SF] 已从文件恢复 N 个文件的时间戳
# [SF] fs.watchFile 已监听 N 个 session 文件
```

4. 检查 sessions 目录：
```bash
ls -la ~/.openclaw/agents/main/sessions/*.jsonl | head -5
```
