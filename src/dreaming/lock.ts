import * as fs from "fs";
import * as path from "path";

export interface DreamLockPayload {
  pid: number;
  startedAt: number;
}

function parseLockPayload(filePath: string): DreamLockPayload | null {
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw) as DreamLockPayload;
    if (!parsed || typeof parsed.pid !== "number" || typeof parsed.startedAt !== "number") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// 默认锁过期时间：2小时（进程卡死时基于 mtime 兜底清理）
const DEFAULT_LOCK_TTL_MS = 2 * 60 * 60 * 1000;

function isLockStale(lockFilePath: string, ttlMs: number): boolean {
  try {
    const stat = fs.statSync(lockFilePath);
    return Date.now() - stat.mtimeMs > ttlMs;
  } catch {
    return false;
  }
}

export function acquireDreamLock(lockFilePath: string, pid: number = process.pid, ttlMs: number = DEFAULT_LOCK_TTL_MS): boolean {
  try {
    const dir = path.dirname(lockFilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const fd = fs.openSync(lockFilePath, "wx");
    fs.writeFileSync(fd, JSON.stringify({ pid, startedAt: Date.now() } satisfies DreamLockPayload, null, 2), "utf-8");
    fs.closeSync(fd);
    return true;
  } catch {
    const existing = parseLockPayload(lockFilePath);
    // 两个条件认为锁已失效，可以抢：
    // 1. 原进程已不存在（pid 无效）
    // 2. 原进程还存在，但锁文件 mtime 超过 ttl（进程卡死超过阈值）
    const processGone = !existing || !isProcessAlive(existing.pid);
    const lockExpired = isLockStale(lockFilePath, ttlMs);
    if (processGone || lockExpired) {
      try {
        fs.unlinkSync(lockFilePath);
        console.log(`[Lock] 清理过期锁: processGone=${processGone}, lockExpired=${lockExpired}`);
      } catch {
        return false;
      }
      return acquireDreamLock(lockFilePath, pid, ttlMs);
    }
    return false;
  }
}

export function releaseDreamLock(lockFilePath: string): void {
  try {
    if (fs.existsSync(lockFilePath)) {
      fs.unlinkSync(lockFilePath);
    }
  } catch {
    // 释放锁失败不抛错，避免覆盖主流程业务错误
  }
}

export function isDreamRunning(lockFilePath: string): boolean {
  if (!fs.existsSync(lockFilePath)) return false;
  const payload = parseLockPayload(lockFilePath);
  if (!payload) return false;
  return isProcessAlive(payload.pid);
}
