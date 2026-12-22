# OpenClaw Gateway 状态检查（2026-08-31）

## 关键发现

### 健康检查端点
- **端口**: 18789
- **Health API**: http://localhost:18789/health → {"ok":true,"status":"live"}
- **控制界面**: http://localhost:18789/ — OpenClaw Control UI（Web面板）

### 消息队列超时限制
- **每会话任务超时**: 300秒（5分钟）
- **日志示例**: per-chat task exceeded 300000ms cap (key=feishu:main:oc_xxx); evicting from queue
- **后果**: 长任务超时后，后续同会话消息会被踢出队列，导致新消息覆盖旧任务

### 进程监控要点

| 组件 | 进程特征 | 检查命令 |
|------|---------|---------|
| Gateway | node openclaw/dist/index.js gateway --port 18789 | ps aux | grep openclaw |
| Save-Fragment Hook | node .../hooks/save-fragment/handler.js | ps aux | grep handler.js |
| 浏览器自动化 | node -e "const puppeteer = require..." | ps aux | grep node.*-e |

### 浏览器自动化进程
大强常启动多个 Puppeteer/Camoufox 进程测试反检测：
- **Camoufox**: headless Firefox，模拟真实浏览器指纹
- **Puppeteer**: Chrome headless，可配置 stealth 参数
- **注意**: 多个并行任务会积累大量 node -e 进程

## 诊断命令速查

```bash
# 快速状态检查
curl -s http://localhost:18789/health
ps aux | grep -E "openclaw|handler.js" | grep -v grep

# 查看活跃自动化任务
ps aux | grep "node -e" | grep -v grep | wc -l

# 查看最后处理的 session
cat ~/.openclaw/workspace/hooks/save-fragment/last_processed_timestamp.json
```
