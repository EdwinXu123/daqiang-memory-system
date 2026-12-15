#!/usr/bin/env node

/**
 * 自动备份脚本
 * 
 * 功能：
 * - 备份 data/ 目录到 backup/ 目录
 * - 按日期命名备份文件
 * - 保留最近 N 个备份
 * - 可选压缩备份
 * 
 * 使用方法：
 * node scripts/backup.js
 * node scripts/backup.js --keep 7  # 保留最近 7 个备份
 * node scripts/backup.js --no-zip  # 不压缩
 */

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

// 配置
const PROJECT_ROOT = path.join(__dirname, "..");
const DATA_DIR = path.join(PROJECT_ROOT, "data");
const BACKUP_DIR = path.join(PROJECT_ROOT, "backup");
const KEEP_DEFAULT = 7;

// 解析命令行参数
const args = process.argv.slice(2);
const keepIndex = args.indexOf("--keep");
const keepRaw = keepIndex >= 0 ? parseInt(args[keepIndex + 1], 10) : NaN;
// --keep 后面没给值（或给了非数字）时 parseInt 得 NaN，slice(NaN) 会把所有备份删光
if (keepIndex >= 0 && (!Number.isFinite(keepRaw) || keepRaw < 1)) {
  console.error(`❌ --keep 需要一个 ≥1 的数字，收到: ${JSON.stringify(args[keepIndex + 1])}`);
  process.exit(1);
}
const keepCount = Number.isFinite(keepRaw) ? keepRaw : KEEP_DEFAULT;
const noZip = args.includes("--no-zip");

// 确保备份目录存在
if (!fs.existsSync(BACKUP_DIR)) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  console.log(`✅ 创建备份目录：${BACKUP_DIR}`);
}

// 生成备份文件名
const date = new Date();
const dateStr = date.toISOString().replace(/[:.]/g, "-").split("T")[0];
const timestamp = date.toISOString().replace(/[:.]/g, "-");
const backupName = `memory-backup-${timestamp}`;

console.log(`\n📦 开始备份 memory-system 数据...`);
console.log(`📂 源目录：${DATA_DIR}`);
console.log(`📁 备份名称：${backupName}`);
console.log(`📝 保留数量：${keepCount} 个\n`);

// 检查数据目录是否存在
if (!fs.existsSync(DATA_DIR)) {
  console.error("❌ 数据目录不存在:", DATA_DIR);
  process.exit(1);
}

try {
  // 执行备份
  if (noZip) {
    // 不压缩，直接复制
    const backupPath = path.join(BACKUP_DIR, backupName);
    copyDirectory(DATA_DIR, backupPath);
    console.log(`✅ 备份完成：${backupPath}`);
  } else {
    // 压缩备份（使用 zip）
    const zipFile = path.join(BACKUP_DIR, `${backupName}.zip`);
    
    // Windows PowerShell
    if (process.platform === "win32") {
      const command = `Compress-Archive -Path "${DATA_DIR}\\*" -DestinationPath "${zipFile}" -Force`;
      execSync(command, { stdio: "inherit", shell: "powershell" });
    } else {
      // Linux/Mac 使用 zip
      const command = `cd "${PROJECT_ROOT}" && zip -r "${zipFile}" data/`;
      execSync(command, { stdio: "inherit" });
    }
    
    console.log(`✅ 备份完成：${zipFile}`);
    
    // 显示备份大小
    const stats = fs.statSync(zipFile);
    const size = (stats.size / 1024 / 1024).toFixed(2);
    console.log(`📊 备份大小：${size} MB`);
  }
  
  // 清理旧备份
  console.log(`\n🧹 清理旧备份（保留最近 ${keepCount} 个）...`);
  cleanupOldBackups(keepCount);
  
  console.log("\n✨ 备份任务完成！\n");
  
} catch (error) {
  console.error("\n❌ 备份失败:", error.message);
  process.exit(1);
}

/**
 * 递归复制目录
 */
function copyDirectory(src, dest) {
  // 创建目标目录
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true });
  }
  
  // 复制文件
  const entries = fs.readdirSync(src, { withFileTypes: true });
  
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    
    if (entry.isDirectory()) {
      copyDirectory(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * 清理旧备份
 */
function cleanupOldBackups(keepCount) {
  const backups = fs.readdirSync(BACKUP_DIR)
    .filter(name => name.startsWith("memory-backup-"))
    .sort()
    .reverse(); // 新的在前
  
  if (backups.length <= keepCount) {
    console.log(`✅ 当前备份数 (${backups.length}) 未超过限制，无需清理`);
    return;
  }
  
  const toDelete = backups.slice(keepCount);
  
  for (const backup of toDelete) {
    const backupPath = path.join(BACKUP_DIR, backup);
    try {
      if (fs.statSync(backupPath).isDirectory()) {
        fs.rmSync(backupPath, { recursive: true, force: true });
      } else {
        fs.unlinkSync(backupPath);
      }
      console.log(`   🗑️  删除：${backup}`);
    } catch (error) {
      console.error(`   ⚠️  删除失败：${backup}`, error.message);
    }
  }
  
  console.log(`✅ 已删除 ${toDelete.length} 个旧备份`);
}
