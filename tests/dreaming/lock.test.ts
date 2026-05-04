import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { acquireDreamLock, isDreamRunning, releaseDreamLock } from "../../src/dreaming/lock";

describe("dream lock", () => {
  it("同一时刻只允许一个进程拿到锁", () => {
    const lockPath = path.join(os.tmpdir(), `dream-lock-${Date.now()}.lock`);

    const first = acquireDreamLock(lockPath, process.pid);
    const second = acquireDreamLock(lockPath, process.pid + 10000);

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(isDreamRunning(lockPath)).toBe(true);

    releaseDreamLock(lockPath);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("可清理僵尸锁并重新获取", () => {
    const lockPath = path.join(os.tmpdir(), `dream-zombie-lock-${Date.now()}.lock`);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, startedAt: Date.now() }), "utf-8"); // 使用极大 pid 模拟已退出进程

    const acquired = acquireDreamLock(lockPath, process.pid);
    expect(acquired).toBe(true);

    releaseDreamLock(lockPath);
  });
});
