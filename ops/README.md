# ops —— 部署模板

这里放的是**从本机导出的部署定义**，为了可读性与可移植性，路径和 ID 已替换成占位符，用前请自行替换：

| 文件 | 用途 | 要替换的占位符 |
|---|---|---|
| `com.xu.memory-hook.plist` | macOS LaunchAgent：常驻跑 `consumers/openclaw-hook/handler.js`，KeepAlive | `YOUR_USER`、`YOUR_FEISHU_NAME`（可选，可删整个 `EnvironmentVariables` 段） |
| `openclaw-cron-dream.json` | OpenClaw cron 任务：每晚 03:00 跑 `dist/cron-dream.js` 做梦 | `<YOUR_FEISHU_OPEN_ID>`、`YOUR_USER`（`owner.sessionKey` 里的 `direct:ou_...` 也要换） |

使用示例（macOS）：

```bash
# 1. 替换占位符
sed -e "s/YOUR_USER/$(whoami)/g" -e "s/YOUR_FEISHU_NAME/你的飞书显示名/g" \
  ops/com.xu.memory-hook.plist > ~/Library/LaunchAgents/com.xu.memory-hook.plist
# 2. 加载（已经加载过就先 bootout）
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.xu.memory-hook.plist
launchctl list | grep memory-hook
```

改完 `handler.js` 后要重启才生效：`launchctl kickstart -k gui/$(id -u)/com.xu.memory-hook`。

OpenClaw cron 的定义是 JSON（从 `~/.openclaw/state/openclaw.sqlite` 的 `cron_jobs` 表导出），按 OpenClaw 自己的 cron 导入方式导入即可；不想用飞书通知就把 `delivery` / `failureAlert` 整段删掉，`OPENCLAW_FEISHU_TARGET` 留空。
