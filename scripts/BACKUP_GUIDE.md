# 自动备份配置示例

## 使用方法

### 手动备份
```bash
# 基本备份（保留最近 7 个，使用压缩）
node scripts/backup.js

# 保留最近 30 个备份
node scripts/backup.js --keep 30

# 不压缩（快速备份）
node scripts/backup.js --no-zip

# 组合选项
node scripts/backup.js --keep 15 --no-zip
```

## Windows 任务计划程序设置

### 方法 1：使用任务计划程序 GUI

1. 打开"任务计划程序"
2. 点击"创建基本任务"
3. 名称：`Memory System Backup`
4. 触发器：每天
5. 时间：建议凌晨 3:00
6. 操作：启动程序
   - 程序/脚本：`node`
   - 添加参数：`scripts/backup.js --keep 7`
   - 起始于：`C:\Users\Administrator\.openclaw\workspace\memory-system`

### 方法 2：使用 PowerShell 命令

```powershell
# 创建每天凌晨 3 点执行的备份任务
$action = New-ScheduledTaskAction -Execute "node" `
  -Argument "scripts/backup.js --keep 7" `
  -WorkingDirectory "C:\Users\Administrator\.openclaw\workspace\memory-system"

$trigger = New-ScheduledTaskTrigger -Daily -At 3am

Register-ScheduledTask -TaskName "MemorySystemBackup" `
  -Action $action `
  -Trigger $trigger `
  -Description "自动备份 memory-system 数据" `
  -User "Administrator"
```

### 方法 3：使用 schtasks 命令

```cmd
schtasks /create /tn "MemorySystemBackup" /tr "node scripts/backup.js --keep 7" /sc daily /st 03:00 /ru Administrator /rp "" /sd "C:\Users\Administrator\.openclaw\workspace\memory-system"
```

## Linux/Mac Cron 设置

### 编辑 crontab
```bash
crontab -e
```

### 添加以下行（每天凌晨 3 点执行）
```cron
0 3 * * * cd /path/to/memory-system && /usr/bin/node scripts/backup.js --keep 7 >> backup.log 2>&1
```

### 每周日执行
```cron
0 3 * * 0 cd /path/to/memory-system && /usr/bin/node scripts/backup.js --keep 4 >> backup.log 2>&1
```

## 备份文件位置

备份文件保存在：`C:\Users\Administrator\.openclaw\workspace\memory-system\backup\`

文件名格式：`memory-backup-YYYY-MM-DD-HH-mm-ss-sss.zip`

## 恢复备份

### 从 ZIP 恢复
```bash
# Windows PowerShell
Expand-Archive -Path "backup/memory-backup-2026-04-09.zip" -DestinationPath "data/" -Force

# Linux/Mac
unzip backup/memory-backup-2026-04-09.zip -d data/
```

### 从目录恢复
```bash
# 直接复制
cp -r backup/memory-backup-2026-04-09/* data/
```

## 注意事项

1. **磁盘空间**: 确保有足够的磁盘空间存储备份
2. **备份时间**: 建议在系统空闲时间执行备份
3. **保留数量**: 根据磁盘空间调整保留数量
4. **监控**: 定期检查备份日志确保备份成功
5. **测试恢复**: 定期测试从备份恢复数据

## 备份日志

备份日志输出到控制台，可以重定向到文件：

```bash
node scripts/backup.js >> backup.log 2>&1
```

## 故障排除

### 问题：备份失败
- 检查磁盘空间
- 检查文件权限
- 查看错误日志

### 问题：备份文件过大
- 使用 `--no-zip` 选项（更快但占用更多空间）
- 减少保留的备份数量
- 排除大型 LanceDB 事务文件

### 问题：定时任务未执行
- 检查任务计划程序状态
- 检查用户权限
- 查看系统日志
