/**
 * Cron Dream Script - 独立进程执行 Dream
 *
 * 由 MemorySystem.dream() spawn 出来，在独立进程中运行
 * 不会阻塞主 session
 */

import * as path from "path";
import * as fs from "fs";
import { acquireDreamLock, releaseDreamLock, touchDreamLock } from "./dreaming/lock";

// OpenClaw Gateway 配置（用于发送报告）
const GATEWAY_URL = process.env.OPENCLAW_GATEWAY_URL || "http://127.0.0.1:18789";
const GATEWAY_TOKEN = process.env.OPENCLAW_GATEWAY_TOKEN || (() => {
    // fallback: read .env.dream at project root (.gitignore excludes it from VCS)
    try {
        const envFile = path.join(__dirname, "..", ".env.dream");
        if (fs.existsSync(envFile)) {
            const line = fs.readFileSync(envFile, "utf8").split("\n").find((l: string) => l.startsWith("OPENCLAW_GATEWAY_TOKEN="));
            if (line) return line.split("=").slice(1).join("=").trim();
        }
    } catch {}
    return "";
})();
const FEISHU_TARGET = process.env.OPENCLAW_FEISHU_TARGET || "ou_f151193b45187b8848c29463def4ef78";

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

interface DreamResult {
  triggered: boolean;
  pruned: number;
  demoted: number;
  added: number;
  processedFragments: number;
  durationMs: number;
}

async function notifyOpenClawFeishu(result: DreamResult): Promise<void> {
  if (!GATEWAY_TOKEN) {
    console.warn("[cron-dream] OPENCLAW_GATEWAY_TOKEN not set, skip notification");
    return;
  }

  const durationSec = Math.round(result.durationMs / 1000);
  const msg = `🧠 做梦报告\n\n• 处理碎片：${result.processedFragments} 条\n• 新增记忆：+${result.added} 条\n• 淘汰/降级：${result.pruned}/${result.demoted}\n• 耗时：${durationSec} 秒\n\n✅ Dream Loop 完成`;

  // 本地落盘兜底：gateway 不可用时写入日志文件
  const FALLBACK_LOG = path.join(__dirname, "..", "data", "dream_report.log");
  const fallbackEntry = `[${new Date().toISOString()}] processed=${result.processedFragments} added=${result.added} pruned=${result.pruned} demoted=${result.demoted} duration=${durationSec}s\n`;

  try {
    const res = await fetch(`${GATEWAY_URL}/tools/invoke`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${GATEWAY_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tool: "message",
        action: "send",
        args: {
          channel: "feishu",
          target: FEISHU_TARGET,
          message: msg,
        },
      }),
    });
    const data = await res.json() as any;
    if (data.ok) {
      console.log("[cron-dream] Feishu notification sent successfully");
    } else {
      console.error("[cron-dream] Feishu notification failed:", data.error?.message);
      // gateway 响应了但发送失败 → 落盘兜底
      fs.appendFileSync(FALLBACK_LOG, fallbackEntry);
    }
  } catch (e: any) {
    console.error("[cron-dream] Failed to send Feishu notification:", e.message);
    // gateway 不可达 → 落盘兜底
    fs.appendFileSync(FALLBACK_LOG, fallbackEntry);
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

  // 锁心跳：每 10 分钟刷一次 mtime，避免长跑（>2h）的活锁被别的进程当成卡死抢走
  const lockHeartbeat = setInterval(() => touchDreamLock(DREAM_LOCK_FILE, process.pid), 10 * 60 * 1000);
  lockHeartbeat.unref();

  // 硬性看门狗：不管内部发生什么，超过上限就强制退出。
  // 锁由下面注册的 process.on('exit') 钩子释放，所以这里 exit 不会留死锁。
  const MAX_RUNTIME_MIN = Math.max(1, parseInt(process.env.DREAM_MAX_RUNTIME_MIN || "50", 10));
  const watchdog = setTimeout(() => {
    console.error(`[cron-dream] 运行超过 ${MAX_RUNTIME_MIN} 分钟硬上限，强制退出（锁由 exit 钩子释放）`);
    process.exit(2);
  }, MAX_RUNTIME_MIN * 60 * 1000);
  watchdog.unref(); // 不阻止进程正常结束时退出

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

    // 每月维护：compact 小文件 + 清理历史版本（距上次不足 28 天会自动跳过）
    // 失败不影响做梦结果，包在 try 里兜住
    try {
      const nodePath = require("path");
      const { runMonthlyOptimize } = require("./maintenance/optimize");
      // 数据目录在 storage.dataDir（loadFixedConfig 的绝对路径）；config.dataDir 是不存在的字段，
      // 直接 path.dirname(undefined) 会报 "path argument must be of type string"
      const dataDir = (config as any).storage?.dataDir || (config as any).dataDir;
      if (!dataDir) {
        console.log("[cron-dream] 每月维护跳过: 配置里没有数据目录");
      } else {
        const markerPath = nodePath.join(nodePath.dirname(dataDir), ".last_optimize");
        const opt = await runMonthlyOptimize((ms as any).db, markerPath);
        if (opt.ran) {
          console.log(
            "[cron-dream] 每月维护完成:",
            opt.tables.map((t: any) => `${t.name}:${t.rowsBefore}→${t.rowsAfter}`).join(", ")
          );

          // 召回信号只增不减，顺手清掉 180 天前的（保留期内足够评估碎片热度）
          try {
            await ms.signalStore.deleteOlderThan(180);
          } catch (e: any) {
            console.log("[cron-dream] 信号清理失败（不影响主流程）:", e?.message ?? e);
          }

          // 180 天归档复审：只报告 + 续期，不删除任何数据
          try {
            const review = await ms.reviewArchivedMemories();
            if (review.due > 0) {
              console.log(
                `[cron-dream] 归档复审: 到期 ${review.due} 条（${review.referenced} 条期间被取用过），已续期 ${review.renewed} 条`
              );
            }
          } catch (e: any) {
            console.warn("[cron-dream] 归档复审失败（不影响做梦）:", e.message);
          }
        } else {
          console.log(`[cron-dream] 每月维护跳过: ${opt.skippedReason}`);
        }
      }
    } catch (e: any) {
      console.warn("[cron-dream] 每月维护失败（不影响做梦）:", e.message);
    }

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

    // 发送飞书报告
    await notifyOpenClawFeishu(result);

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
