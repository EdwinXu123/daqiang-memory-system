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

/**
 * 原子地抢走过期锁。
 * rename 是原子操作：多个进程同时判定「锁过期」时，只有一个能 rename 成功。
 * 抢到后还要核对内容仍是刚才判断过的那把锁，避免误删别人刚建的新锁。
 */
function stealStaleLock(lockFilePath: string, expected: DreamLockPayload | null): boolean {
  const tmpPath = `${lockFilePath}.stale.${process.pid}.${Date.now()}`;
  try {
    fs.renameSync(lockFilePath, tmpPath);
  } catch {
    return false; // 别人先抢走了，或锁已经不存在
  }

  const got = parseLockPayload(tmpPath);
  const sameLock =
    expected === null
      ? got === null
      : got !== null && got.pid === expected.pid && got.startedAt === expected.startedAt;

  if (!sameLock) {
    // 抢到的不是我们判断过的那把（期间被人释放又重新获取）：尽量原样放回
    try {
      if (!fs.existsSync(lockFilePath)) fs.renameSync(tmpPath, lockFilePath);
      else fs.unlinkSync(tmpPath);
    } catch {
      // 放不回去也不影响正确性：当前锁文件里是一把有效的锁
    }
    return false;
  }

  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // 删不掉也不阻塞，tmp 文件无副作用
  }
  return true;
}

/**
 * 刷新锁文件的 mtime（心跳）。
 * 锁的过期判定看 mtime：长时间正常运行却不刷新，会被另一个进程当成「卡死的锁」抢走，
 * 结果两个做梦进程并发写同一个库和 checkpoint。
 */
export function touchDreamLock(lockFilePath: string, pid: number = process.pid): void {
  try {
    const payload = parseLockPayload(lockFilePath);
    if (!payload || payload.pid !== pid) return;
    const now = new Date();
    fs.utimesSync(lockFilePath, now, now);
  } catch {
    /* 锁没了/没权限：下一次 acquire 会重新判断，这里不打扰主流程 */
  }
}

export function acquireDreamLock(lockFilePath: string, pid: number = process.pid, ttlMs: number = DEFAULT_LOCK_TTL_MS, retried: boolean = false): boolean {
  try {
    const dir = path.dirname(lockFilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const fd = fs.openSync(lockFilePath, "wx");
    fs.writeFileSync(fd, JSON.stringify({ pid, startedAt: Date.now() } satisfies DreamLockPayload, null, 2), "utf-8");
    fs.closeSync(fd);
    return true;
  } catch (err: any) {
    // 只有「锁已存在」才是正常的竞争；其它错误（目录没权限、磁盘满）不能假装是锁被占
    if (err?.code !== "EEXIST") {
      console.error(`[Lock] 获取锁失败（非竞争原因）: ${err?.message ?? err}`);
      return false;
    }
    const existing = parseLockPayload(lockFilePath);
    // 两个条件认为锁已失效，可以抢：
    // 1. 原进程已不存在（pid 无效）
    // 2. 原进程还存在，但锁文件 mtime 超过 ttl（进程卡死超过阈值）
    const processGone = !existing || !isProcessAlive(existing.pid);
    const lockExpired = isLockStale(lockFilePath, ttlMs);
    if (!processGone && !lockExpired) return false;

    if (!stealStaleLock(lockFilePath, existing)) return false;
    console.log(`[Lock] 清理过期锁: processGone=${processGone}, lockExpired=${lockExpired}`);
    // 只重试一次：抢到过期锁后又失败，说明有别人同时在抢，交给下一轮
    return retried ? false : acquireDreamLock(lockFilePath, pid, ttlMs, true);
  }
}

/**
 * 释放锁。带属主校验：不是自己建的锁不动，避免把正在跑的另一轮做梦的锁删掉。
 */
export function releaseDreamLock(lockFilePath: string, pid: number = process.pid): void {
  try {
    const payload = parseLockPayload(lockFilePath);
    if (payload && payload.pid !== pid) {
      console.warn(`[Lock] 跳过释放：锁属于 pid ${payload.pid}，当前 pid ${pid}`);
      return;
    }
    // payload 为 null（文件损坏/空）时按原行为清理，否则坏锁会一直卡住做梦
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
