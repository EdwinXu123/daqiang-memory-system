/**
 * Checkpoint Store - 断点续传
 *
 * 负责记录做梦进度，崩溃后能从断点恢复
 */

import * as fs from "fs";
import * as path from "path";

export interface DreamCheckpoint {
  lastProcessedTimestamp: number;  // 最后处理完的碎片时间戳
  lastProcessedId: string;       // 配合时间戳双重保险
  batchCount: number;             // 已完成批次数
  totalProcessed: number;         // 已处理碎片总数
  startedAt: number;              // 本轮做梦开始时间
  updatedAt: number;              // 最后更新时间
}

export class CheckpointStore {
  private checkpointPath: string;

  constructor(dataDir: string) {
    this.checkpointPath = path.join(dataDir, ".dream_checkpoint");
  }

  /**
   * 加载 checkpoint
   * @returns null 如果不存在
   */
  load(): DreamCheckpoint | null {
    try {
      if (fs.existsSync(this.checkpointPath)) {
        const content = fs.readFileSync(this.checkpointPath, "utf-8");
        return JSON.parse(content) as DreamCheckpoint;
      }
    } catch (error) {
      console.warn("[Checkpoint] 加载失败:", (error as Error).message);
    }
    return null;
  }

  /**
   * 保存 checkpoint
   */
  save(checkpoint: DreamCheckpoint): void {
    // 原子写：先写临时文件再 rename。
    // 直接覆盖写时，进程若在写到一半被 kill（看门狗 exit(2) / 断电），
    // 会留下半截 JSON，下次 load 解析失败等于整轮进度全丢。
    const tmp = `${this.checkpointPath}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(checkpoint, null, 2), "utf-8");
      fs.renameSync(tmp, this.checkpointPath);
    } catch (error) {
      console.error("[Checkpoint] 保存失败:", (error as Error).message);
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  /**
   * 清除 checkpoint（做梦全部完成后）
   */
  clear(): void {
    try {
      if (fs.existsSync(this.checkpointPath)) {
        fs.unlinkSync(this.checkpointPath);
        console.log("[Checkpoint] 已清除");
      }
    } catch (error) {
      console.error("[Checkpoint] 清除失败:", (error as Error).message);
    }
  }

  /**
   * 检查是否存在有效 checkpoint
   */
  exists(): boolean {
    return fs.existsSync(this.checkpointPath);
  }
}

