import { CronScheduler, getNextRunTime, parseCron, PRESET_SCHEDULES } from "../../src/cron/scheduler";

describe("getNextRunTime 时区", () => {
  it("cron 按配置时区的墙上时间解释，不跟宿主机时区走", () => {
    const from = new Date("2026-01-10T00:00:00Z"); // 上海 08:00 / 纽约前一天 19:00

    // 上海：当天 9:00 = 01:00Z
    expect(getNextRunTime("0 9 * * *", from, "Asia/Shanghai")).toBe(Date.parse("2026-01-10T01:00:00Z"));
    // 纽约：EST(UTC-5) 下 9:00 = 14:00Z
    expect(getNextRunTime("0 9 * * *", from, "America/New_York")).toBe(Date.parse("2026-01-10T14:00:00Z"));
  });

  it("夏令时切换后偏移正确（纽约 3 月转 EDT）", () => {
    const from = new Date("2026-03-09T00:00:00Z"); // 纽约已是 EDT(UTC-4)
    expect(getNextRunTime("0 9 * * *", from, "America/New_York")).toBe(Date.parse("2026-03-09T13:00:00Z"));
  });

  it("不传时区时默认上海", () => {
    const from = new Date("2026-01-10T00:00:00Z");
    expect(getNextRunTime("0 9 * * *", from)).toBe(getNextRunTime("0 9 * * *", from, "Asia/Shanghai"));
  });
});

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

describe("parseCron", () => {
  it("通配符返回完整取值域", () => {
    const s = parseCron("* * * * *");
    expect(s.minute).toHaveLength(60);
    expect(s.hour).toHaveLength(24);
    expect(s.day).toHaveLength(31);
    expect(s.month).toHaveLength(12);
    expect(s.weekday).toHaveLength(8); // 0-7，0 和 7 都是周日
  });

  it("单值、范围、列表、步长", () => {
    const s = parseCron("5 1-3,10 1-5 * 0");
    expect(s.minute).toEqual([5]);
    expect(s.hour).toEqual([1, 2, 3, 10]);
    expect(s.day).toEqual([1, 2, 3, 4, 5]);
    expect(parseCron("*/15 * * * *").minute).toEqual([0, 15, 30, 45]);
    expect(parseCron("0 0-10/5 * * *").hour).toEqual([0, 5, 10]);
  });

  it("去重排序、容忍多余空格", () => {
    expect(parseCron("5,5,1 * * * *").minute).toEqual([1, 5]);
    expect(() => parseCron("0  3   *  *  *")).not.toThrow();
  });

  it("字段数不对抛错", () => {
    expect(() => parseCron("0 3 *")).toThrow(/Invalid cron expression/);
  });

  it("步长 0 抛错而不是死循环", () => {
    expect(() => parseCron("*/0 * * * *")).toThrow(/Invalid cron step/);
  });

  it("越界单值报错而不是静默丢弃", () => {
    expect(() => parseCron("99 * * * *")).toThrow(/Invalid cron field value/);
  });
});

describe("getNextRunTime 更多边界", () => {
  it("当天已过点顺延到明天", () => {
    const from = new Date("2026-06-01T16:00:00");
    const next = new Date(getNextRunTime("0 15 * * *", from));
    expect(next.getDate()).toBe(2);
    expect(next.getHours()).toBe(15);
  });

  it("永不成立的表达式退回 24 小时后", () => {
    const from = new Date("2026-06-01T10:00:00");
    expect(getNextRunTime("0 0 30 2 *", from)).toBe(from.getTime() + 24 * 3600 * 1000);
  });

  it("预置表达式都能解析", () => {
    for (const cron of Object.values(PRESET_SCHEDULES)) {
      expect(getNextRunTime(cron, new Date("2026-06-01T10:00:00"))).toBeGreaterThan(
        new Date("2026-06-01T10:00:00").getTime()
      );
    }
  });
});

describe("CronScheduler 执行语义", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date(2026, 5, 1, 10, 0, 0) });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("到点执行回调并重排下一次", async () => {
    const exec = jest.fn().mockResolvedValue(undefined);
    const s = new CronScheduler({}, exec);
    s.addJob("a", "A", { schedule: "0 15 * * *" });
    s.start();

    await jest.advanceTimersByTimeAsync(5 * 3600 * 1000);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0][0].id).toBe("a");
    expect(s.getJobStatus("a")!.lastRun).toBe(new Date(2026, 5, 1, 15, 0, 0).getTime());

    await jest.advanceTimersByTimeAsync(24 * 3600 * 1000);
    expect(exec).toHaveBeenCalledTimes(2);
    s.stop();
  });

  it("回调抛错不中断调度", async () => {
    const exec = jest.fn().mockRejectedValue(new Error("boom"));
    const s = new CronScheduler({}, exec);
    s.addJob("a", "A", { schedule: "0 15 * * *" });
    s.start();
    await jest.advanceTimersByTimeAsync(5 * 3600 * 1000);
    await jest.advanceTimersByTimeAsync(24 * 3600 * 1000);
    expect(exec).toHaveBeenCalledTimes(2);
    s.stop();
  });

  it("并发满时跳过本轮但继续重排", async () => {
    let resolveFirst: () => void = () => {};
    const exec = jest.fn()
      .mockImplementationOnce(() => new Promise<void>(r => { resolveFirst = r; }))
      .mockResolvedValue(undefined);
    const s = new CronScheduler({ maxConcurrent: 1 }, exec);
    s.addJob("a", "A", { schedule: "* * * * *" });
    s.start();

    await jest.advanceTimersByTimeAsync(60 * 1000);
    expect(exec).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(60 * 1000); // 撞上限 → 跳过
    expect(exec).toHaveBeenCalledTimes(1);

    resolveFirst();
    await Promise.resolve();
    await jest.advanceTimersByTimeAsync(60 * 1000);
    expect(exec).toHaveBeenCalledTimes(2);
    s.stop();
  });

  it("pause 停止执行，resume 恢复", async () => {
    const exec = jest.fn().mockResolvedValue(undefined);
    const s = new CronScheduler({}, exec);
    s.addJob("a", "A", { schedule: "* * * * *" });
    s.start();
    s.pauseJob("a");
    expect(s.getJobStatus("a")!.status).toBe("paused");
    await jest.advanceTimersByTimeAsync(120 * 1000);
    expect(exec).not.toHaveBeenCalled();

    s.resumeJob("a");
    await jest.advanceTimersByTimeAsync(60 * 1000);
    expect(exec).toHaveBeenCalledTimes(1);
    s.stop();
  });

  it("removeJob 清 timer 与任务记录", () => {
    const s = new CronScheduler();
    s.addJob("a", "A", { schedule: "* * * * *" });
    s.start();
    expect(s.isRunning()).toBe(true);
    s.removeJob("a");
    expect(s.isRunning()).toBe(false);
    expect(s.listJobs()).toHaveLength(0);
  });

  it("triggerJob 手动执行；任务不存在或没有回调时静默", async () => {
    const exec = jest.fn().mockResolvedValue(undefined);
    const s = new CronScheduler({}, exec);
    s.addJob("a", "A", { schedule: "* * * * *" });
    await s.triggerJob("a");
    expect(exec).toHaveBeenCalledTimes(1);
    await s.triggerJob("nope");
    expect(exec).toHaveBeenCalledTimes(1);

    const noExec = new CronScheduler();
    noExec.addJob("b", "B", {});
    await expect(noExec.triggerJob("b")).resolves.toBeUndefined();
  });

  it("enabled:false 不调度", () => {
    const s = new CronScheduler();
    s.addJob("a", "A", { enabled: false });
    s.start();
    expect(s.isRunning()).toBe(false);
  });
});
