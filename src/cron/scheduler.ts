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
      // 单值
      const num = parseInt(part, 10);
      if (num >= min && num <= max) {
        result.push(num);
      }
    }
  }

  return [...new Set(result)].sort((a, b) => a - b);
}

/**
 * 计算下次执行时间
 */
export function getNextRunTime(cron: string, fromDate?: Date): number {
  const schedule = parseCron(cron);
  const now = fromDate || new Date();
  const from = now.getTime();

  // 按天推进再在当天内找时分：原来的「逐分钟搜 24 小时」对周/月表达式一定搜不到，
  // 会退回 now+24h，导致每周任务变成每天触发。
  for (let dayOffset = 0; dayOffset <= 366; dayOffset++) {
    const day = new Date(now);
    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() + dayOffset);

    if (!schedule.month.includes(day.getMonth() + 1)) continue;
    if (!schedule.day.includes(day.getDate())) continue;
    if (!schedule.weekday.includes(day.getDay())) continue;

    for (const h of schedule.hour) {
      for (const m of schedule.minute) {
        const candidate = new Date(day);
        candidate.setHours(h, m, 0, 0);
        if (candidate.getTime() > from) {
          return candidate.getTime();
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
  private runningJobs: Set<string> = new Set();  // 正在执行的 job ID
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
      await this.onExecute(job);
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
    const nextRun = getNextRunTime(schedule);
    job.nextRun = nextRun;

    const delay = nextRun - Date.now();
    
    const timer = setTimeout(async () => {
      if (job.status === "active" && this.onExecute) {
        const maxConcurrent = job.config.maxConcurrent ?? 1;
        if (this.runningJobs.size >= maxConcurrent) {
          console.log(`[CronScheduler] Job ${job.id} skipped: ${this.runningJobs.size}/${maxConcurrent} slots busy`);
          // 重新调度下次执行（不加延迟）
          if (job.status === "active") {
            this.scheduleJob(job);
          }
          return;
        }

        this.runningJobs.add(job.id);
        job.lastRun = Date.now();
        try {
          await this.onExecute(job);
        } catch (error) {
          console.error(`[CronScheduler] Job ${job.id} failed:`, error);
        } finally {
          this.runningJobs.delete(job.id);
        }
      }

      // 重新调度下次执行
      if (job.status === "active") {
        this.scheduleJob(job);
      }
    }, delay);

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
