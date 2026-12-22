/**
 * 每月维护：compact 小文件 + 清理历史版本
 *
 * 背景：LanceDB 是"只追加不改"存储，每次写入都生成新文件 + 新版本清单，老文件原样保留。
 * 从建库起从没清理过，堆了 2.8G 历史副本（真数据只有 100M 出头）。
 *
 * 触发方式：每次做梦（cron-dream）结束后检查，距上次维护满 intervalDays（默认 28 天）才执行。
 * 不用"每月 1 号"这种固定日期 —— 那天要是没跑成功就得再等一个月。
 */

import * as fs from "fs";

export const OPTIMIZE_TABLES = [
  "raw_fragments",
  "refined_memory",
  "archived_memory",
  "fragment_signals",
  "profiles",
  "events",
  "resources",
  "skills",
];

const DEFAULT_INTERVAL_DAYS = 28;

export interface TableOptimizeResult {
  name: string;
  rowsBefore: number;
  rowsAfter: number;
  ok: boolean;
  error?: string;
}

export interface OptimizeResult {
  ran: boolean;
  skippedReason?: string;
  tables: TableOptimizeResult[];
  durationMs: number;
}

/**
 * @param db         LanceDBClient（需要 openTable）
 * @param markerPath 记录上次维护时间的文件
 * @param opts       intervalDays 间隔天数 / force 忽略间隔强制跑
 */
export async function runMonthlyOptimize(
  db: any,
  markerPath: string,
  opts: { intervalDays?: number; force?: boolean } = {}
): Promise<OptimizeResult> {
  const intervalDays = opts.intervalDays ?? DEFAULT_INTERVAL_DAYS;

  // 距上次维护不足间隔 → 跳过
  if (!opts.force) {
    try {
      if (fs.existsSync(markerPath)) {
        const last = parseInt(fs.readFileSync(markerPath, "utf-8").trim(), 10);
        if (Number.isFinite(last) && last > 0) {
          const ageDays = (Date.now() - last) / 86400000;
          if (ageDays < intervalDays) {
            return {
              ran: false,
              skippedReason: `距上次维护 ${ageDays.toFixed(1)} 天 < ${intervalDays} 天`,
              tables: [],
              durationMs: 0,
            };
          }
        }
      }
    } catch {
      // marker 读坏了就当作需要跑
    }
  }

  const t0 = Date.now();
  console.log("[Optimize] 开始每月维护：compact + 清理历史版本");
  const tables: TableOptimizeResult[] = [];

  for (const name of OPTIMIZE_TABLES) {
    let rowsBefore = 0;
    try {
      const tbl = await db.openTable(name);
      rowsBefore = await tbl.countRows();
      // 维护在 gateway 在线时也会跑（做梦是 gateway spawn 的子进程），所以绝不能
      // 用 cleanupOlderThan: new Date() + deleteUnverified：那会删掉「最新清单未引用」的文件，
      // 包括其他进程正在写、尚未提交的数据和 gateway 缓存表句柄依赖的旧版本。
      // 保留 7 天窗口（LanceDB 自己的默认值就是为并发读者留的），且不删未验证文件。
      const cleanupOlderThan = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      await tbl.optimize({ cleanupOlderThan, deleteUnverified: false });
      const rowsAfter = await tbl.countRows();
      const ok = rowsBefore === rowsAfter;
      tables.push({ name, rowsBefore, rowsAfter, ok });
      if (ok) {
        console.log(`[Optimize] ${name}: ${rowsBefore} 行 ✓`);
      } else {
        console.error(`[Optimize] ⚠ ${name} 行数异常 ${rowsBefore} → ${rowsAfter}`);
      }
    } catch (e: any) {
      const msg = String(e?.message ?? "");
      // 空表（0 行）compact 会报 "Cannot read empty range"，属正常，旧版本其实已清掉
      if (/empty range/i.test(msg)) {
        tables.push({ name, rowsBefore, rowsAfter: rowsBefore, ok: true });
        console.log(`[Optimize] ${name}: 空表，跳过 compact`);
      } else {
        tables.push({ name, rowsBefore, rowsAfter: rowsBefore, ok: false, error: msg });
        console.warn(`[Optimize] ${name} 失败: ${msg}`);
      }
    }
  }

  const durationMs = Date.now() - t0;
  const hardFailures = tables.filter(t => !t.ok);

  // 全部成功才更新 marker；有失败就下个月重试
  if (hardFailures.length === 0) {
    try {
      fs.writeFileSync(markerPath, String(Date.now()), "utf-8");
    } catch (e: any) {
      console.warn(`[Optimize] marker 写入失败: ${e.message}`);
    }
  } else {
    console.warn(`[Optimize] ${hardFailures.length} 张表失败，不更新 marker（下次会重试）`);
  }

  console.log(`[Optimize] 完成，耗时 ${(durationMs / 1000).toFixed(1)}s`);
  return { ran: true, tables, durationMs };
}
