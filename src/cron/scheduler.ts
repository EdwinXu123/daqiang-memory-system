/**
 * 定时调度器 - Cron Scheduler
 * 
 * 用于定时触发做梦任务
 */

export interface CronConfig {
  enabled?: boolean;
  schedule?: string;        // cron 表达式
  timezone?: string;        // 时区，默认 Asia/Shanghai
  maxConcurrent?: number;   // 最大并发数
}

export interface CronJob {
  id: string;
  name: string;
  config: CronConfig;
  lastRun?: number;        // 上次运行时间
  nextRun?: number;        // 下次运行时间
  status: "active" | "paused" | "error";
}

const DEFAULT_CONFIG: Required<CronConfig> = {
  enabled: true,
  schedule: "0 3 * * *", // 每天凌晨3点
  timezone: "Asia/Shanghai",
  maxConcurrent: 1
};

/**
 * 解析 cron 表达式（简单实现）
 * 支持：* * * * *
 *       │ │ │ │ │
 *       │ │ │ │ └── 星期 (0-7, 0和7是周日)
 *       │ │ │ └──── 月份 (1-12)
 *       │ │ └────── 日期 (1-31)
 *       │ └──────── 小时 (0-23)
 *       └────────── 分钟 (0-59)
 */
export function parseCron(cron: string): { minute: number[]; hour: number[]; day: number[]; month: number[]; weekday: number[] } {
  const parts = cron.trim().split(/\s+/); // 兼容多空格输入，避免误判字段数量
  
  if (parts.length !== 5) {
    throw new Error(`Invalid cron expression: ${cron}`);
  }

  return {
    minute: parseCronField(parts[0], 0, 59),
    hour: parseCronField(parts[1], 0, 23),
    day: parseCronField(parts[2], 1, 31),
    month: parseCronField(parts[3], 1, 12),
    weekday: parseCronField(parts[4], 0, 7)
  };
}

/**
 * 解析 cron 字段
 */
function parseCronField(field: string, min: number, max: number): number[] {
  if (field === "*") {
    return Array.from({ length: max - min + 1 }, (_, i) => min + i);
  }

  const result: number[] = [];

  for (const part of field.split(",")) {
    if (part.includes("/")) {
      // 步长，如 */5
      const [range, step] = part.split("/");
      const stepNum = parseInt(step, 10);
      if (!Number.isFinite(stepNum) || stepNum <= 0) { // 防止 */0 导致 for 循环永不推进
        throw new Error(`Invalid cron step: ${part}`);
      }
      let start = min;
      let end = max;

      if (range !== "*") {
        if (range.includes("-")) {
          [start, end] = range.split("-").map(Number);
        } else {
          start = parseInt(range, 10);
        }
      }

      for (let i = start; i <= end; i += stepNum) {
        if (i >= min && i <= max) {
          result.push(i);
        }
      }
    } else if (part.includes("-")) {
      // 范围，如 1-5
      const [start, end] = part.split("-").map(Number);
      for (let i = start; i <= end; i++) {
        if (i >= min && i <= max) {
          result.push(i);
        }
      }
    } else {
      // 单值：越界必须报错。旧实现静默丢弃，`0 25 * * *` 这种笔误
      // 会退化成「每天在某个时刻运行」，而使用者以为自己限定了 25 点。
      const num = parseInt(part, 10);
      if (!Number.isFinite(num) || num < min || num > max) {
        throw new Error(`Invalid cron field value: ${part} (expected ${min}-${max})`);
      }
      result.push(num);
    }
  }

  if (result.length === 0) {
    throw new Error(`Invalid cron field: ${field} (no value in ${min}-${max})`);
  }

  return [...new Set(result)].sort((a, b) => a - b);
}

/**
 * 取某个时刻在指定时区的「墙上时间」各字段
 */
function getZonedParts(ts: number, timezone: string): {
  year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number;
} {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false, weekday: "short",
  });
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(new Date(ts))) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24, // 某些 ICU 把午夜给成 24
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: Math.max(0, weekdays.indexOf(parts.weekday)),
  };
}

/** 某时刻在指定时区相对 UTC 的偏移（毫秒） */
function tzOffsetMs(ts: number, timezone: string): number {
  const p = getZonedParts(ts, timezone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ts;
}

/**
 * 把「某时区里的墙上时间」换算成真实时间戳。
 * 先按 UTC 猜一次，再用两次偏移校正（覆盖夏令时切换那一小时）。
 */
function zonedWallTimeToEpoch(y: number, mo: number, d: number, h: number, mi: number, timezone: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let ts = guess - tzOffsetMs(guess, timezone);
  ts = guess - tzOffsetMs(ts, timezone);
  return ts;
}

/**
 * 计算下次执行时间
 *
 * @param timezone IANA 时区名（默认 Asia/Shanghai）。cron 表达式按这个时区的墙上时间解释，
 *                 不再跟着宿主机的本地时区跑（VPS 在东京就是 UTC+9，会差一小时）。
 */
export function getNextRunTime(cron: string, fromDate?: Date, timezone: string = "Asia/Shanghai"): number {
  const schedule = parseCron(cron);
  const now = fromDate || new Date();
  const from = now.getTime();

  const start = getZonedParts(from, timezone);
  // 只在「日历」上推进，用 UTC 表示目标时区的日期，避免宿主时区干扰
  const startDayUtc = Date.UTC(start.year, start.month - 1, start.day);

  // 按天推进再在当天内找时分：原来的「逐分钟搜 24 小时」对周/月表达式一定搜不到，
  // 会退回 now+24h，导致每周任务变成每天触发。
  for (let dayOffset = 0; dayOffset <= 366; dayOffset++) {
    const day = new Date(startDayUtc + dayOffset * 86400000);
    const y = day.getUTCFullYear();
    const mo = day.getUTCMonth() + 1;
    const d = day.getUTCDate();
    const wd = day.getUTCDay();

    if (!schedule.month.includes(mo)) continue;
    // 日与星期：标准 cron 是「两者都受限时取 OR」，这里原来用 AND
    const cronParts = cron.trim().split(/\s+/);
    const dayRestricted = cronParts[2] !== undefined && cronParts[2] !== "*";
    const weekdayRestricted = cronParts[4] !== undefined && cronParts[4] !== "*";
    const dayHit = schedule.day.includes(d);
    // 星期字段允许 7 表示周日，而 getDay() 只返回 0-6
    const weekdayHit = schedule.weekday.includes(wd) || (wd === 0 && schedule.weekday.includes(7));
    if (dayRestricted && weekdayRestricted) {
      if (!dayHit && !weekdayHit) continue;
    } else {
      if (!dayHit) continue;
      if (!weekdayHit) continue;
    }

    for (const h of schedule.hour) {
      for (const m of schedule.minute) {
        const ts = zonedWallTimeToEpoch(y, mo, d, h, m, timezone);
        if (ts > from) {
          return ts;
        }
      }
    }
  }

  // 366 天内都不成立（如 2 月 30 日）：退回 24 小时后，避免调度死循环
  return from + 24 * 60 * 60 * 1000;
}

export class CronScheduler {
  private jobs: Map<string, CronJob> = new Map();
  private timers: Map<string, NodeJS.Timeout> = new Map();
  private runningJobs: Map<string, number> = new Map();  // job ID → 正在执行的次数（per-job 并发计数）
  private onExecute?: (job: CronJob) => Promise<void>;
  private defaultConfig: Required<CronConfig>;
  private started: boolean = false;

  constructor(
    private options: CronConfig = {},
    onExecute?: (job: CronJob) => Promise<void>
  ) {
    this.defaultConfig = { ...DEFAULT_CONFIG, ...options } as Required<CronConfig>;
    this.onExecute = onExecute;
  }

  /**
   * 添加任务
   */
  addJob(id: string, name: string, config: CronConfig): void {
    const job: CronJob = {
      id,
      name,
      config: { ...this.defaultConfig, ...config } as Required<CronConfig>,
      status: "active"
    };

    this.jobs.set(id, job);

    if (this.started && job.config.enabled) {
      this.scheduleJob(job);
    }
  }

  /**
   * 移除任务
   */
  removeJob(id: string): void {
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    this.jobs.delete(id);
  }

  /**
   * 暂停任务
   */
  pauseJob(id: string): void {
    const job = this.jobs.get(id);
    if (job) {
      job.status = "paused";
      const timer = this.timers.get(id);
      if (timer) {
        clearTimeout(timer);
        this.timers.delete(id);
      }
    }
  }

  /**
   * 恢复任务
   */
  resumeJob(id: string): void {
    const job = this.jobs.get(id);
    if (job && job.status === "paused") {
      job.status = "active";
      this.scheduleJob(job);
    }
  }

  /**
   * 手动触发任务
   */
  async triggerJob(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (job && this.onExecute) {
      // 手动触发也必须走并发控制，否则能和定时执行同时跑（两个 dream 并发写同一个库）
      await this.executeJob(job);
    }
  }

  /**
   * 实际执行一个 job（定时与手动触发共用）：按 job 自身的 maxConcurrent 限流。
   */
  private async executeJob(job: CronJob): Promise<boolean> {
    if (!this.onExecute) return false;
    const maxConcurrent = job.config.maxConcurrent ?? 1;
    const running = this.runningJobs.get(job.id) ?? 0;
    if (running >= maxConcurrent) {
      console.log(`[CronScheduler] Job ${job.id} skipped: ${running}/${maxConcurrent} slots busy`);
      return false;
    }

    this.runningJobs.set(job.id, running + 1);
    job.lastRun = Date.now();
    try {
      await this.onExecute(job);
      return true;
    } catch (error) {
      console.error(`[CronScheduler] Job ${job.id} failed:`, error);
      return false;
    } finally {
      const left = (this.runningJobs.get(job.id) ?? 1) - 1;
      if (left > 0) this.runningJobs.set(job.id, left);
      else this.runningJobs.delete(job.id);
    }
  }

  /**
   * 获取任务状态
   */
  getJobStatus(id: string): CronJob | undefined {
    return this.jobs.get(id);
  }

  /**
   * 列出所有任务
   */
  listJobs(): CronJob[] {
    return Array.from(this.jobs.values());
  }

  /**
   * 启动调度器
   */
  start(): void {
    if (this.started) {
      return; // 避免重复 start 导致同一 job 被重复调度
    }
    this.started = true;
    for (const job of this.jobs.values()) {
      if (job.config.enabled && job.status === "active") {
        this.scheduleJob(job);
      }
    }
  }

  /**
   * 停止调度器
   */
  stop(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.started = false;
  }

  /**
   * 检查调度器是否正在运行
   */
  isRunning(): boolean {
    return this.timers.size > 0;
  }

  /**
   * 调度任务
   */
  private scheduleJob(job: CronJob): void {
    const existingTimer = this.timers.get(job.id);
    if (existingTimer) {
      clearTimeout(existingTimer); // 覆盖重调度前先清理旧 timer，防止双链路并发触发
    }

    const schedule = job.config.schedule || DEFAULT_CONFIG.schedule;
    const nextRun = getNextRunTime(schedule, undefined, job.config.timezone || DEFAULT_CONFIG.timezone);
    job.nextRun = nextRun;

    const delay = nextRun - Date.now();
    // setTimeout 的上限是 2^31-1 ms（约 24.8 天），超过会被 Node 改成 1ms：
    // 月度任务会变成连续狂跑。超过上限就先睡到上限，醒来后重新按 cron 算。
    const MAX_TIMEOUT = 2147483647;
    if (delay > MAX_TIMEOUT) {
      const timer = setTimeout(() => this.scheduleJob(job), MAX_TIMEOUT);
      timer.unref?.();  // 不阻止短生命周期进程退出（gateway 有其他句柄保持存活）
      this.timers.set(job.id, timer);
      return;
    }

    const timer = setTimeout(async () => {
      if (job.status === "active") {
        await this.executeJob(job);
      }

      // 重新调度下次执行。必须同时看 started：stop() 不改 job.status，
      // 只按 status 判断会让正在跑的 job 结束后把定时器重新装回来，close() 形同虚设。
      if (this.started && job.status === "active") {
        this.scheduleJob(job);
      }
    }, delay);
    timer.unref?.();  // 不阻止短生命周期进程退出
    this.timers.set(job.id, timer);
  }
}

/**
 * 预定义调度配置
 */
export const PRESET_SCHEDULES = {
  /** 每天凌晨3点 */
  daily3am: "0 3 * * *",
  
  /** 每天凌晨3-5点每小时 */
  hourly3to5: "0 3-5 * * *",
  
  /** 每6小时 */
  every6hours: "0 */6 * * *",
  
  /** 每周日凌晨3点 */
  weeklySunday: "0 3 * * 0"
};
