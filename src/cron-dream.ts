/**
 * Cron Dream Script - 独立进程执行 Dream
 *
 * 由 MemorySystem.dream() spawn 出来，在独立进程中运行
 * 不会阻塞主 session
 */

import * as path from "path";
import * as fs from "fs";
import { acquireDreamLock, releaseDreamLock } from "./dreaming/lock";

// 设置工作目录到项目根目录（确保路径正确）
const projectRoot = path.join(__dirname, "..");
process.chdir(projectRoot);

const TRIGGER_FILE = path.join(__dirname, "..", "data", ".dream_trigger_pending");
const DREAM_LOCK_FILE = process.env.DREAM_LOCK_FILE || path.join(__dirname, "..", "data", ".dream_process.lock");

// 兜底锁释放：uncaughtException / unhandledRejection 走不到 finally，靠 exit 事件保证锁释放
// 注意：exit 事件中只能执行同步操作
process.on('exit', (code) => {
  try {
    if (fs.existsSync(DREAM_LOCK_FILE)) {
      const payload = parseLockPayloadSafe(DREAM_LOCK_FILE);
      // 只删除自己进程持有的锁，不碰别人的
      if (payload && payload.pid === process.pid) {
        fs.unlinkSync(DREAM_LOCK_FILE);
      }
    }
  } catch {
    // exit 事件中不抛错
  }
});

// uncaughtException：打印错误后让进程自然退出（exit 事件会触发锁释放）
process.on('uncaughtException', (err) => {
  console.error(`[cron-dream] uncaughtException: ${err.message}\n${err.stack}`);
  process.exit(1);
});

// unhandledRejection：同上
process.on('unhandledRejection', (reason) => {
  console.error(`[cron-dream] unhandledRejection: ${reason}`);
  process.exit(1);
});

function parseLockPayloadSafe(filePath: string): { pid: number; startedAt: number } | null {
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.pid !== "number" || typeof parsed.startedAt !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

interface TriggerInfo {
  triggeredAt: number;
  pid: number;
  status: "running" | "completed" | "failed";
  fragmentCount?: number;
  error?: string;
}

function writeTriggerFile(status: TriggerInfo) {
  try {
    fs.writeFileSync(TRIGGER_FILE, JSON.stringify(status, null, 2), "utf-8");
  } catch (e) {
    console.error("[cron-dream] Failed to write trigger file:", e);
  }
}

function removeTriggerFile(): void {
  try {
    if (fs.existsSync(TRIGGER_FILE)) {
      fs.unlinkSync(TRIGGER_FILE); // 完成后清理一次性触发文件，避免遗留 completed 状态误导观察
    }
  } catch (e) {
    console.error("[cron-dream] Failed to remove trigger file:", e);
  }
}

async function runDream() {
  console.log("[cron-dream] Starting dream in isolated process...");
  console.log("[cron-dream] PID:", process.pid);
  console.log("[cron-dream] CWD:", process.cwd());

  let ms: any = null;
  let exitCode = 0;
  let lockAcquired = false;

  lockAcquired = acquireDreamLock(DREAM_LOCK_FILE, process.pid);
  if (!lockAcquired) {
    console.log("[cron-dream] Another dream process is running, skip this run.");
    process.exit(0); // 并发冲突时直接退出，保证同一时刻仅一个做梦进程执行
  }

  // 启动时写入 trigger 文件（running 状态）
  writeTriggerFile({
    triggeredAt: Date.now(),
    pid: process.pid!,
    status: "running"
  });

  try {
    const { createMemorySystem } = require("./index");
    const { loadFixedConfig } = require("./config/fixed-config");
    const config = loadFixedConfig();

    ms = await createMemorySystem(config);
    console.log("[cron-dream] MemorySystem initialized");

    const result = await ms.runDream(true);

    // Dream 完成后同步到 L1 缓存
    await ms.memories.syncToLayer1();

    console.log("[cron-dream] Dream completed:", JSON.stringify({
      triggered: result.triggered,
      pruned: result.pruned,
      demoted: result.demoted,
      added: result.added,
      processedFragments: result.processedFragments,
      durationMs: result.durationMs
    }));

    writeTriggerFile({
      triggeredAt: Date.now(),
      pid: process.pid!,
      status: "completed",
      fragmentCount: result.processedFragments
    });
    removeTriggerFile(); // completed 后立即删除；running/failed 状态继续保留文件

    console.log("[cron-dream] Done");
  } catch (error: any) {
    console.error("[cron-dream] Dream failed:", error.message);
    writeTriggerFile({
      triggeredAt: Date.now(),
      pid: process.pid!,
      status: "failed",
      error: error.message
    });
    exitCode = 1;
  } finally {
    if (lockAcquired) {
      releaseDreamLock(DREAM_LOCK_FILE); // 无论成功失败都释放锁，避免死锁
    }
    // 确保 cleanup 在所有情况下都执行
    if (ms) {
      try {
        // 记录进程结束事件
        ms.dreamLoop.getEventLogger().processEnd(exitCode);
        ms.dreamLoop.close();
        await ms.close();
        console.log("[cron-dream] MemorySystem closed");
      } catch (e) {
        console.error("[cron-dream] Error closing MemorySystem:", e);
      }
    }
    process.exit(exitCode);
  }
}

runDream();
