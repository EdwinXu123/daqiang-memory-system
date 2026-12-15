import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { acquireDreamLock, isDreamRunning, releaseDreamLock } from "../../src/dreaming/lock";

function tmpLock(): string {
  return path.join(os.tmpdir(), `dream-lock-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.lock`);
}

describe("dream lock", () => {
  it("同一时刻只允许一个进程拿到锁", () => {
    const lockPath = tmpLock();

    const first = acquireDreamLock(lockPath, process.pid);
    const second = acquireDreamLock(lockPath, process.pid + 10000);

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(isDreamRunning(lockPath)).toBe(true);

    releaseDreamLock(lockPath);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("可清理僵尸锁并重新获取", () => {
    const lockPath = tmpLock();
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, startedAt: Date.now() }), "utf-8"); // 使用极大 pid 模拟已退出进程

    const acquired = acquireDreamLock(lockPath, process.pid);
    expect(acquired).toBe(true);

    releaseDreamLock(lockPath);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("过期锁（进程还活着但超过 TTL）可被抢走，且只被抢一次", () => {
    const lockPath = tmpLock();
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() - 10000 }), "utf-8");
    // 把 mtime 改到很久以前，模拟卡死的进程
    const old = new Date(Date.now() - 10000);
    fs.utimesSync(lockPath, old, old);

    const ttl = 1000;
    const stolen = acquireDreamLock(lockPath, process.pid, ttl);
    expect(stolen).toBe(true);

    // 第二次不该再抢：新锁是新写的，mtime 是现在
    const again = acquireDreamLock(lockPath, process.pid + 1, ttl);
    expect(again).toBe(false);

    // 抢锁后没有残留的 .stale.* 临时文件
    const dir = path.dirname(lockPath);
    const leftovers = fs.readdirSync(dir).filter(f => f.startsWith(path.basename(lockPath) + ".stale."));
    expect(leftovers).toEqual([]);

    releaseDreamLock(lockPath);
  });

  it("不会释放别人的锁", () => {
    const lockPath = tmpLock();
    expect(acquireDreamLock(lockPath, process.pid)).toBe(true);

    releaseDreamLock(lockPath, process.pid + 1); // 假装是另一个进程来释放
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(isDreamRunning(lockPath)).toBe(true);

    releaseDreamLock(lockPath, process.pid);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("锁文件损坏时仍能清理", () => {
    const lockPath = tmpLock();
    fs.writeFileSync(lockPath, "not json", "utf-8");

    releaseDreamLock(lockPath, process.pid);
    expect(fs.existsSync(lockPath)).toBe(false);
  });
});
