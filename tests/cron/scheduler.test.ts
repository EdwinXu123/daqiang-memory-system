import { CronScheduler, getNextRunTime } from "../../src/cron/scheduler";

describe("cron scheduler", () => {
  it("getNextRunTime 不应返回当前分钟，必须是未来时间", () => {
    const from = new Date("2026-01-01T03:00:30");
    const next = getNextRunTime("0 3 * * *", from);
    expect(next).toBeGreaterThan(from.getTime());
  });

  it("每周表达式应算出真正的下周，而不是退回 24 小时后", () => {
    // 2026-01-01 是周四；下一个周日 3:00 应在 3 天后，不是 24 小时后
    const from = new Date("2026-01-01T10:00:00");
    const next = getNextRunTime("0 3 * * 0", from);
    const nextDate = new Date(next);
    expect(nextDate.getDay()).toBe(0);
    expect(nextDate.getHours()).toBe(3);
    expect(nextDate.getMinutes()).toBe(0);
    expect(next - from.getTime()).toBeGreaterThan(24 * 60 * 60 * 1000);
  });

  it("每月表达式应跨月正确", () => {
    // 从 1 月 15 日看，下一个 1 号 3:00 应在 2 月
    const from = new Date("2026-01-15T10:00:00");
    const next = new Date(getNextRunTime("0 3 1 * *", from));
    expect(next.getMonth()).toBe(1); // 2 月
    expect(next.getDate()).toBe(1);
    expect(next.getHours()).toBe(3);
  });

  it("重复调用 start 不应重复调度同一个任务", () => {
    const scheduler = new CronScheduler({}, async () => {});
    scheduler.addJob("dream", "Dream", { enabled: true, schedule: "* * * * *" });

    scheduler.start();
    scheduler.start();

    expect((scheduler as any).timers.size).toBe(1);
    scheduler.stop();
  });

  it("已启动后新增任务应被调度一次", () => {
    const scheduler = new CronScheduler({}, async () => {});
    scheduler.start();
    scheduler.addJob("job-1", "Job1", { enabled: true, schedule: "* * * * *" });

    expect((scheduler as any).timers.size).toBe(1);
    scheduler.stop();
  });
});
