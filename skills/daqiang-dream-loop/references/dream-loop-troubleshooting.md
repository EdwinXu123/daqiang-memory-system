# Dream Loop 故障排查

## 问题现象

Dream Loop 未按预期执行，碎片累积未处理。

## 诊断步骤

### 1. 检查 LaunchAgent 状态

```bash
# 查看是否加载
launchctl list | grep daqiang

# 期望输出: 78 com.daqiang.memory-dream
# 如果显示 -: 表示未加载
```

### 2. 检查日志文件

```bash
# Dream 日志（应该定期更新）
ls -la ~/.openclaw/logs/memory-dream.log
tail -50 ~/.openclaw/logs/memory-dream.log

# 错误日志
cat ~/.openclaw/logs/memory-dream.err.log
```

### 3. 检查碎片状态

```bash
node -e "
const lancedb = require('/Users/edwin/Project/memory-system/node_modules/@lancedb/lancedb');
(async () => {
  const db = await lancedb.connect('/Users/edwin/Project/memory-system/data/raw_fragments_db.lance');
  const t = await db.openTable('raw_fragments');
  const all = await t.query().toArray();
  let dreamed=0, undreamed=0;
  all.forEach(r => { if(r.is_dreamed) dreamed++; else undreamed++; });
  console.log('Total:', all.length, 'Dreamed:', dreamed, 'Undreamed:', undreamed);
})();
"
```

### 4. 手动运行 Dream

```bash
cd ~/Project/memory-system && node dist/cron-dream.js
```

## 已知问题

### LaunchAgent 加载失败

**症状**: `launchctl load` 报 `Input/output error`

**原因**: macOS LaunchAgents 权限问题

**解决**:
```bash
# 使用 bootstrap 替代 load（需要 root）
sudo launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.daqiang.memory-dream.plist
```

### 碎片累积

如果 undreamed 碎片超过 50 条，说明 Dream Loop 已经中断超过一天。

## 案例记录

### 2026-09-16 故障排查

**问题**: 大哥问"大强记忆系统的做梦有问题吧？为什么处理碎片为0？"

**排查过程**:
1. 检查 gateway.log 发现 07:56 收到消息，08:01 超时被踢出队列
2. 检查碎片状态: 1023 total, 1000 dreamed, 23 undreamed
3. 检查 LaunchAgent: `launchctl load` 报 `Input/output error`
4. 手动运行 dream: 成功处理 23 条碎片，新增 1 条记忆

**根因**: LaunchAgent 未成功加载，导致每天 3 点定时任务未执行

**解决**: 
- 临时方案: 手动运行 `node dist/cron-dream.js`
- 长期方案: 使用 `sudo launchctl bootstrap` 修复 LaunchAgent

**结论**: Dream Loop 本身工作正常，问题是定时触发机制失效
