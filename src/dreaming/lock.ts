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

export function acquireDreamLock(lockFilePath: string, pid: number = process.pid): boolean {
  try {
    const dir = path.dirname(lockFilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const fd = fs.openSync(lockFilePath, "wx");
    fs.writeFileSync(fd, JSON.stringify({ pid, startedAt: Date.now() } satisfies DreamLockPayload, null, 2), "utf-8");
    fs.closeSync(fd);
    return true;
  } catch {
    const existing = parseLockPayload(lockFilePath);
    if (existing && !isProcessAlive(existing.pid)) {
      try {
        fs.unlinkSync(lockFilePath); // 发现僵尸锁时主动清理，避免永远无法启动做梦
      } catch {
        return false;
      }
      return acquireDreamLock(lockFilePath, pid);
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
