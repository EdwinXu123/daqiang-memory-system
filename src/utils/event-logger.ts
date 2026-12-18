/**
 * 事件日志 - 追踪做梦过程关键节点
 * 写入 dream_events_YYYYMMDD.csv
 */

import * as fs from "fs";
import * as path from "path";

// 与 llm.ts 保持一致，写入 data/ 目录
const DATA_DIR = path.join(__dirname, "..", "..", "data");

/** 北京时间时区偏移（毫秒） */
const CST_OFFSET = 8 * 60 * 60 * 1000;

/** 返回北京时间字符串（格式：YYYY-MM-DD HH:mm:ss.SSS，无时区后缀） */
function cstISO(): string {
  const now = new Date(Date.now() + CST_OFFSET);
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}.${pad(now.getUTCMilliseconds(), 3)}`;
}

/** 返回北京时间日期 YYYYMMDD（用于文件名） */
function cstDate(): string {
  const now = new Date(Date.now() + CST_OFFSET);
  return now.toISOString().slice(0, 10).replace(/-/g, "");
}

/**
 * 标准 CSV 字段转义：字段含逗号/换行/双引号时用双引号包裹，字段内双引号转成 ""
 */
function escapeCSVField(field: string): string {
  if (field === null || field === undefined) return "";
  const str = String(field);
  if (str.includes(",") || str.includes('"') || str.includes("\n") || str.includes("\r")) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

export type DreamEvent =
  | "batch_start"
  | "llm_call"
  | "l2_write"
  | "mark_dreamed"
  | "batch_end"
  | "error"
  | "process_start"
  | "process_end"
  | "query_fragments"
  | "consolidate_start"
  | "consolidate_summarize"
  | "consolidate_merge"
  | "consolidate_contradiction"
  | "consolidate_dedup"
  | "consolidate_score"
  | "consolidate_end"
  | "l2_add"
  | "l2_skip"
  | "zero_output";

export interface DreamEventRecord {
  timestamp: string;
  event: DreamEvent;
  batch?: number;
  fragments?: number;
  detail?: string;
  duration_ms?: number;
  error?: string;
}

export class DreamEventLogger {
  private dataDir: string;
  private logPath: string = "";
  private currentDate: string = "";
  private writeStream: fs.WriteStream | null = null;

  constructor(dataDir?: string) {
    // 用调用方给的 data 目录（跟着配置走），否则日志会写到安装目录，换个部署就找不到了
    this.dataDir = dataDir ?? DATA_DIR;
    this.logPath = path.join(this.dataDir, `dream_events_${cstDate()}.csv`);
    this.pruneOldLogs();
  }

  /** 每天一个 CSV，从不清理会无限增长：只保留最近 N 天。 */
  private pruneOldLogs(keepDays: number = 30): void {
    try {
      if (!fs.existsSync(this.dataDir)) return;
      const cutoff = Date.now() - keepDays * 86400000;
      for (const name of fs.readdirSync(this.dataDir)) {
        const m = /^dream_events_(\d{8})\.csv$/.exec(name);
        if (!m) continue;
        const filePath = path.join(this.dataDir, name);
        const stat = fs.statSync(filePath);
        if (stat.mtimeMs < cutoff) {
          fs.unlinkSync(filePath);
        }
      }
    } catch (e: any) {
      console.warn("[DreamEventLogger] 清理旧日志失败:", e?.message ?? e);
    }
  }

  private ensureHeader(): void {
    if (!fs.existsSync(this.logPath)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(
        this.logPath,
        "timestamp,event,batch,fragments,detail,duration_ms,error\n",
        "utf8"
      );
    }
  }

  private open(): void {
    const today = cstDate();
    // 长驻进程跨天：文件名是按天算的，不换文件就会一直写昨天那个
    if (this.writeStream && this.currentDate !== today) {
      try { this.writeStream.end(); } catch { /* ignore */ }
      this.writeStream = null;
    }
    if (!this.writeStream) {
      this.currentDate = today;
      this.logPath = path.join(this.dataDir, `dream_events_${today}.csv`);
      try {
        this.ensureHeader();
        const stream = fs.createWriteStream(this.logPath, { flags: "a" });
        // 没有 error 监听时，EPIPE/ENOSPC/EACCES 会变成未捕获异常，把整个进程带走
        stream.on("error", (err) => {
          console.error("[DreamEventLogger] 写日志失败，暂停日志:", err.message);
          if (this.writeStream === stream) this.writeStream = null;
          try { stream.destroy(); } catch { /* ignore */ }
        });
        this.writeStream = stream;
      } catch (e: any) {
        console.error("[DreamEventLogger] 打开日志失败:", e?.message ?? e);
      }
    }
  }

  log(record: DreamEventRecord): void {
    this.open();
    if (!this.writeStream) return; // 日志失败不能影响做梦主流程
    const row = [
      record.timestamp,
      record.event,
      record.batch ?? "",
      record.fragments ?? "",
      escapeCSVField(record.detail ?? ""),
      record.duration_ms ?? "",
      escapeCSVField(record.error ?? ""),
    ].join(",");
    try {
      this.writeStream.write(row + "\n");
    } catch (e: any) {
      console.error("[DreamEventLogger] 写入失败:", e?.message ?? e);
    }
  }

  event(event: DreamEvent, detail?: string): void {
    this.log({ timestamp: cstISO(), event, detail });
  }

  batchStart(batch: number, fragments: number): void {
    this.log({
      timestamp: cstISO(),
      event: "batch_start",
      batch,
      fragments,
      detail: `batch ${batch} started`,
    });
  }

  llmCall(operation: string, duration_ms: number, detail?: string): void {
    this.log({
      timestamp: cstISO(),
      event: "llm_call",
      detail: `${operation} ${detail ?? ""}`.trim(),
      duration_ms,
    });
  }

  queryFragments(count: number, duration_ms: number): void {
    this.log({
      timestamp: cstISO(),
      event: "query_fragments",
      fragments: count,
      detail: `found ${count} undreamed fragments`,
      duration_ms,
    });
  }

  consolidateStart(batch: number, fragmentCount: number): void {
    this.log({
      timestamp: cstISO(),
      event: "consolidate_start",
      batch,
      fragments: fragmentCount,
      detail: "consolidation started",
    });
  }

  consolidateStep(step: string, duration_ms: number, detail?: string): void {
    this.log({
      timestamp: cstISO(),
      event: `consolidate_${step}` as DreamEvent,
      duration_ms,
      detail,
    });
  }

  consolidateEnd(batch: number, before: number, after: number, duration_ms: number): void {
    this.log({
      timestamp: cstISO(),
      event: "consolidate_end",
      batch,
      fragments: after,
      detail: `consolidation done: ${before} entries → ${after} entries`,
      duration_ms,
    });
  }

  l2Add(batch: number, added: number, skipped: number): void {
    this.log({
      timestamp: cstISO(),
      event: "l2_add",
      batch,
      fragments: added,
      detail: `added ${added} memories, skipped ${skipped}`,
    });
  }

  l2Skip(batch: number, reason: string, count: number): void {
    this.log({
      timestamp: cstISO(),
      event: "l2_skip",
      batch,
      fragments: count,
      detail: reason,
    });
  }

  l2Write(count: number, detail?: string): void {
    this.log({
      timestamp: cstISO(),
      event: "l2_write",
      detail: `added ${count} memories${detail ? ` (${detail})` : ""}`,
    });
  }

  markDreamed(count: number, ok: boolean, error?: string): void {
    this.log({
      timestamp: cstISO(),
      event: "mark_dreamed",
      fragments: count,
      detail: ok ? "completed OK" : "FAILED",
      error,
    });
  }

  /** 零产出守卫：一批非空碎片经重试仍整理出 0 条记忆，打点便于排查，同时该批已被 park 为 is_failed */
  zeroOutput(batch: number, fragments: number, detail: string): void {
    this.log({
      timestamp: cstISO(),
      event: "zero_output",
      batch,
      fragments,
      detail,
    });
  }

  batchEnd(batch: number, added: number, processed: number): void {
    this.log({
      timestamp: cstISO(),
      event: "batch_end",
      batch,
      fragments: processed,
      detail: `processed ${processed} → added ${added} memories`,
    });
  }

  processEnd(code: number, signal?: string): void {
    this.log({
      timestamp: cstISO(),
      event: "process_end",
      detail: `exit code ${code}${signal ? `, signal ${signal}` : ""}`,
    });
    this.close();
  }

  close(): void {
    if (this.writeStream) {
      this.writeStream.end();
      this.writeStream = null;
    }
  }
}
