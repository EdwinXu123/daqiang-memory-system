import { CronScheduler, getNextRunTime } from "../../src/cron/scheduler";

describe("cron scheduler", () => {
  it("getNextRunTime 不应返回当前分钟，必须是未来时间", () => {
    const from = new Date("2026-01-01T03:00:30");
    const next = getNextRunTime("0 3 * * *", from);
    expect(next).toBeGreaterThan(from.getTime());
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
