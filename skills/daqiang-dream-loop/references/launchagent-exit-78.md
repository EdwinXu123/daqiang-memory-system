# LaunchAgent 退出码 78：plist 里的 node 绝对路径失效

> ⚠️ 先纠正 SKILL.md 里的错误注释：
> `launchctl list | grep daqiang` 的示例写着「期望: 78 com.daqiang.memory-dream」——**这是错的**。
> 78 不是期望值，是失败码（EX_CONFIG：launchd 无法 exec）。照那句读会把故障当成健康状态。

## launchctl list 三列的正确读法

```
$ launchctl list | grep -iE "daqiang|memory-hook"
-	78	com.daqiang.memory-dream     ← 故障：程序路径失效
31544	-15	com.xu.memory-hook           ← 正在运行（PID 31544，上次退出 -15=SIGTERM，被重启过）
```

| 列 | 含义 |
|----|------|
| 第 1 列 | PID。数字=正在运行；`-`=当前没跑（**定时任务没到点是常态，不是故障**） |
| 第 2 列 | 上次退出码。`0`=正常；`78`=可执行文件找不到（EX_CONFIG）；`-15`=被 SIGTERM 杀 |
| 第 3 列 | label |

`-  0  com.daqiang.memory-dream` = 待触发、正常。
`-  78` = 坏的。

## 症状组合（2026-10-24 实例）

- `launchctl list | grep daqiang` → `-  78  com.daqiang.memory-dream`
- `~/.openclaw/logs/memory-dream.log` 和 `.err.log` **都是 0 字节**
- `~/Project/memory-system/data/cron.log` 停在很久以前（本例 8/16）
- `DREAM_MEMORY.md` 却每天都在更新 → **假活**，那是 hook 进程初始化 MemoryMD 时顺带 sync 的，不是 dream 干的
- undreamed 碎片只有 10 条 → 也看着正常，因为历史碎片早炼完了，"新东西没人炼"还没暴露

**核心判断**：日志为空 ≠ 进程跑起来但没输出。launchd 自己 exec 失败时**一个字节都不会写**。必须查退出码 + plist 程序路径，别只 tail 日志。

## 根因

plist 的 `ProgramArguments[0]` 写死了绝对路径：

```
/Users/edwin/.npm-global/bin/node        ← 已不存在
```

系统现在的 node 是 `/opt/homebrew/bin/node`（v22.23.1）。绝对路径失效 → launchd 无法 exec → 78。
hook 那个 plist 用的就是 `/opt/homebrew/bin/node`，所以它一直活着。

## 排查（三步，全只读）

```bash
plutil -p ~/Library/LaunchAgents/com.daqiang.memory-dream.plist   # 看 ProgramArguments[0] / 工作目录 / 日志路径
ls -la /Users/edwin/.npm-global/bin/node                          # 验证程序是否存在（No such file = 命中）
launchctl list | grep daqiang                                     # 看退出码
which -a node; node -v                                            # 取当前真实 node 路径
```

补充：`StandardOutPath` / `StandardErrorPath` 指向 `~/.openclaw/logs/memory-dream*.log`，
注意**不是** `~/.openclaw/logs/gateway.log` 那套，也不是项目内 `data/cron.log`（那是 cron-dream 自己写的）。

## 修复（属系统不可逆改动，先跟大哥要许可）

1. 把 `ProgramArguments[0]` 改成 `which node` 的实际路径（当前 `/opt/homebrew/bin/node`）
2. 重新加载：
   ```bash
   launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.daqiang.memory-dream.plist
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.daqiang.memory-dream.plist
   ```
3. 验证：`launchctl list | grep daqiang` 退出码回到 0；手动跑一次确认能出日志
   ```bash
   cd ~/Project/memory-system && node dist/cron-dream.js
   ```
   （会真调 LLM 并写 L2，跑之前确认可以动手）

## 同类风险

任何 plist 只要 `ProgramArguments[0]` 写死 node/npm/python 绝对路径，换 node 版本、清理 `~/.npm-global`、切 nvm 都会静默打死任务，且日志为空。看到"日志 0 字节 + 退出码 78"就直接查路径，不要绕去查业务代码。
