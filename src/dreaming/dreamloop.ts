/**
 * 做梦调度核心 - DreamLoop
 *
 * 负责判断何时触发做梦,以及执行做梦流程
 */

import { FragmentStore } from "../data/fragments";
import { MemoryStore } from "../data/memory-store";
import { ArchiveStore } from "../data/archive";
import { DreamingService } from "./consolidate";
import { SynapsePruner } from "./pruner";
import { FragmentSignalStore } from "../data/fragment-signals";
import { EventStore } from "../data/event-store";
import { CheckpointStore, DreamCheckpoint } from "../data/checkpoint";
import { DreamEventLogger } from "../utils/event-logger";
import * as fs from "fs";
import * as path from "path";

export interface DreamConfig {
  /** 定时触发开关：on=每天指定小时触发，off=关掉定时触发 */
  scheduledMode: "on" | "off";
  /** 每批处理碎片数量 */
  batchSize?: number;
  /** 每批间隔等待毫秒数 */
  batchIntervalMs?: number;
  /** MEMORY.md 最大行数 */
  maxMemoryLines: number;
  /** 最大 token 数 */
  maxTokens?: number;
  /** 定时触发：小时（0-23） */
  scheduledHour?: number;
  /** MEMORY.md 文件路径（绝对路径） */
  memoryMdPath?: string;
  /** data 目录（用于 checkpoint 存储） */
  dataDir?: string;
}

export interface DreamResult {
  triggered: boolean;
  pruned: number;
  demoted: number;
  added: number;
  deleted: number;
  processedFragments: number;
  memoryLines: number;
  durationMs: number;
}

export class DreamLoop {
  private config: any;
  private checkpointStore: CheckpointStore;
  private eventLogger: DreamEventLogger;
  private eventStore?: EventStore;

  constructor(
    private fragmentStore: FragmentStore,
    private memoryStore: MemoryStore,
    private archiveStore: ArchiveStore,
    private dreamingService: DreamingService,
    private pruner: SynapsePruner,
    private signalStore: FragmentSignalStore,
    config: DreamConfig,
    eventLogger?: DreamEventLogger,
    eventStore?: EventStore
  ) {
    this.config = {
      scheduledMode: config.scheduledMode ?? "on",
      maxMemoryLines: config.maxMemoryLines,
      batchSize: config.batchSize ?? 50,
      batchIntervalMs: config.batchIntervalMs ?? Math.max(0, (parseInt(process.env.DREAM_BATCH_INTERVAL_SEC || "30", 10) || 30) * 1000),
      scheduledHour: config.scheduledHour ?? 3,
      memoryMdPath: config.memoryMdPath ?? "MEMORY.md",
      dataDir: config.dataDir ?? path.dirname(config.memoryMdPath ?? "MEMORY.md"),
      ttlDays: config.dreaming?.ttlDays ?? 180
    };
    this.checkpointStore = new CheckpointStore(config.dataDir ?? path.dirname(config.memoryMdPath ?? "MEMORY.md"));
    this.eventLogger = eventLogger ?? new DreamEventLogger(this.config.dataDir);
    this.eventStore = eventStore;
  }

  /**
   * 判断是否应该触发做梦
   * 触发条件：定时触发（每天指定小时）或强制触发
   */
  async shouldTrigger(force = false): Promise<boolean> {
    if (force) return true;

    // 定时触发（每天指定小时）
    if (this.config.scheduledMode === "on") {
      const now = new Date();
      const currentHour = now.getHours();
      if (currentHour === this.config.scheduledHour) {
        return true;
      }
    }

    return false;
  }

  /**
   * 运行时更新触发配置（用于热加载）
   */
  updateTriggerConfig(partial: Partial<Pick<DreamConfig, "scheduledMode" | "scheduledHour">>): void {
    this.config = {
      ...this.config,
      ...partial
    };
  }

  /**
   * 执行做梦
   * 循环处理所有未做梦的碎片，直到全部处理完
   * 支持断点续传：崩溃后可从上次位置恢复
   *
   * @param force 跳过定时检查，强制执行
   * @param startTimestamp 强制起始时间戳（用于 force-dream.js 强制从指定位置重跑）。
   *                       传入具体数值时优先于此参数，忽略 checkpoint；
   *                       不传（undefined）时使用 checkpoint，实现断点续传。
   */
  async run(force = false, startTimestamp?: number): Promise<DreamResult> {
    const startTime = Date.now();
    this.eventLogger.event("process_start", `force=${force}`);

    if (!await this.shouldTrigger(force)) {
      return {
        triggered: false,
        pruned: 0,
        demoted: 0,
        added: 0,
        deleted: 0,
        processedFragments: 0,
        memoryLines: 0,
        durationMs: Date.now() - startTime
      };
    }

    // ===== 断点续传：加载 checkpoint =====
    // startTimestamp 有具体值（哪怕是 0）→ 强制从指定位置重跑，忽略 checkpoint
    // startTimestamp 为 undefined → 使用 checkpoint，实现崩溃恢复
    const checkpoint = this.checkpointStore.load();
    let lastProcessedTimestamp = 0;
    let batchCount = 0;
    let totalProcessed = 0;

    if (startTimestamp != null) {
      // 强制起始：force-dream.js 场景，忽略 checkpoint，从头/从指定位置开始
      lastProcessedTimestamp = startTimestamp;
      console.log(`[DreamLoop] 强制起始模式，忽略 checkpoint，startTimestamp=${startTimestamp}`);
    } else if (checkpoint) {
      lastProcessedTimestamp = checkpoint.lastProcessedTimestamp;
      batchCount = checkpoint.batchCount;
      totalProcessed = checkpoint.totalProcessed;
      console.log(`[DreamLoop] 从 checkpoint 恢复`);
      console.log(`  已处理到时间戳: ${lastProcessedTimestamp}`);
      console.log(`  已完成 ${batchCount} 批，共 ${totalProcessed} 条碎片`);
    }

    let totalAdded = 0;
    let totalDemoted = 0;
    let totalDeleted = 0;
    const BATCH_SIZE = this.config.batchSize;

    // 循环处理所有未做梦的碎片（每批独立容错，失败不影响其他批次）
    while (true) {
      // getUndreamed 也纳入 try 保护：若查询超时/报错（如 LanceDB 全表扫描 hang），
      // 异常不会冒泡导致整个 run() 崩溃，而是继续重试或等待，避免"只跑两批就停止"的问题。
      let fragments: import("../data/fragments").Fragment[] = [];
      try {
        const queryStart = Date.now();
        fragments = await this.fragmentStore.getUndreamed(
          BATCH_SIZE,
          lastProcessedTimestamp || undefined,  // 用时间游标跳过已处理碎片，undefined 时从头开始
          true,
          "after"
        );
        this.eventLogger.queryFragments(fragments.length, Date.now() - queryStart);
      } catch (e: any) {
        console.error(`[DreamLoop] getUndreamed 查询失败: ${e?.message}，${this.config.batchIntervalMs / 1000}s 后重试...`);
        await new Promise(resolve => setTimeout(resolve, this.config.batchIntervalMs));
        continue; // 继续下一轮循环重试
      }

      if (fragments.length === 0) {
        console.log('[DreamLoop] 所有碎片已处理完毕');
        break;
      }

      batchCount++;
      this.eventLogger.batchStart(batchCount, fragments.length);
      console.log(`[DreamLoop] 本批待处理: ${fragments.length} 条未做梦碎片（最早时间戳: ${fragments[0].timestamp}）`);

      try {
        const memories = await this.memoryStore.getAll();
        const consolidated = await this.dreamingService.consolidate(fragments, memories);

        const existingMemoryIds = new Set(memories.map(m => m.id));
        const newMemoryIds = new Set(
          consolidated
            .filter(m => !existingMemoryIds.has(m.id))
            .map(m => m.id)
        );

        const uniqueProcessedIds = [...new Set([
          ...fragments.map(f => f.id),
          ...consolidated.flatMap(mem => mem.sourceFragments ?? [])
        ])];

        // 获取新记忆的 signal 统计，传给 pruner 做加权
        const newMemoryIdList = [...newMemoryIds];
        let signalStats = new Map<string, { recallCount: number; uniqueQueries: number }>();
        if (newMemoryIdList.length > 0) {
          try {
            signalStats = await this.signalStore.getSignalStatsBatch(newMemoryIdList);
            console.log(`[DreamLoop] 信号统计已加载: ${newMemoryIdList.length} 条新记忆, ${signalStats.size} 条有信号`);
          } catch (e: any) {
            console.warn(`[DreamLoop] 信号统计加载失败: ${e.message}`);
            signalStats = new Map();
          }
        }

        const { toKeep } = this.pruner.pruneWithSignals(
          consolidated,
          memories,
          signalStats,
          this.config.maxMemoryLines,
          newMemoryIds
        );

        const existingIds = new Set(memories.map(m => m.content.substring(0, 100)));
        const addedThisBatchContents = new Set<string>();
        let addedThisBatch = 0;
        let skippedExisting = 0;
        let skippedInternal = 0;
        for (const memory of toKeep) {
          const contentKey = memory.content.substring(0, 100);

          if (existingIds.has(contentKey)) {
            skippedExisting++;
            this.eventLogger.l2Skip(batchCount, `duplicate with L2: ${contentKey.substring(0, 30)}...`, 1);
            continue;
          }

          if (addedThisBatchContents.has(contentKey)) {
            skippedInternal++;
            this.eventLogger.l2Skip(batchCount, `duplicate in batch: ${contentKey.substring(0, 30)}...`, 1);
            continue;
          }

          await this.memoryStore.add({
            content: memory.content,
            embedding: memory.embedding || new Array(1024).fill(0),
            score: memory.score,
            tags: memory.tags,
            sourceFragments: memory.sourceFragments
          });
          addedThisBatch++;
          addedThisBatchContents.add(contentKey);
        }
        this.eventLogger.l2Add(batchCount, addedThisBatch, skippedExisting + skippedInternal);

        const lastFragment = fragments[fragments.length - 1];
        totalProcessed += fragments.length;

        // 先 markDreamed（幂等操作），成功后再保存 checkpoint
        // 如果 markDreamed 失败，不更新 checkpoint，下次重试同一批
        console.log(`[DreamLoop] >>> markDreamed called: ${uniqueProcessedIds.length} ids, first: ${uniqueProcessedIds[0] || 'none'}`);
        try {
          await this.fragmentStore.markDreamed(uniqueProcessedIds);
          console.log(`[DreamLoop] >>> markDreamed completed OK`);
          this.eventLogger.markDreamed(uniqueProcessedIds.length, true);
        } catch (e: any) {
          console.error(`[DreamLoop] >>> markDreamed FAILED: ${e.message}`);
          this.eventLogger.markDreamed(uniqueProcessedIds.length, false, e.message);
          throw e;
        }

        // markDreamed 成功后才更新 checkpoint
        lastProcessedTimestamp = lastFragment.timestamp;
        this.checkpointStore.save({
          lastProcessedTimestamp,
          lastProcessedId: lastFragment.id,
          batchCount,
          totalProcessed,
          startedAt: Date.now(),
          updatedAt: Date.now()
        });

        totalAdded += addedThisBatch;
        this.eventLogger.l2Write(addedThisBatch, `skip_existing=${skippedExisting}, skip_internal=${skippedInternal}`);
        this.eventLogger.batchEnd(batchCount, addedThisBatch, fragments.length);
        console.log(`[DreamLoop] 本批完成: 处理${fragments.length}碎片 → 新增${addedThisBatch}记忆 (跳过 ${skippedExisting} 条L2重复, ${skippedInternal} 条本批重复)`);
      } catch (error: any) {
        // 处理失败：不打失败标记，不保存 checkpoint
        // 下次 cron 启动时重试这批碎片
        console.error(`[DreamLoop] 本批处理失败 (${fragments.length} 碎片), 下次重试: ${error.message}`);
        this.eventLogger.batchEnd(batchCount, 0, 0);
      }

      console.log(`[DreamLoop] 本批完成，等待 ${this.config.batchIntervalMs / 1000} 秒后继续下一批...`);
      await new Promise(resolve => setTimeout(resolve, this.config.batchIntervalMs));
    }

    // Step 3: 事件提取 — 从所有已处理的碎片中提取 fact/decision/commitment/preference/question/foresight
    if (this.eventStore && totalProcessed > 0) {
      try {
        const { EventExtractor } = await import("./event-extractor");
        const extractor = new EventExtractor(this.eventStore, this.fragmentStore);
        // 提取所有 dreamed 碎片的 ID（已做梦的）
        const allDreamed = await this.fragmentStore.getUndreamed(99999, undefined, false, "after");
        // 实际上需要的是所有 dreamed=true 的碎片，但 getUndreamed 过滤了 dreamed=true
        // 改用 getAll 然后过滤
        const allFrags = await this.fragmentStore.getAll();
        const dreamedIds = allFrags.filter(f => f.isDreamed).map(f => f.id);
        if (dreamedIds.length > 0) {
          const extractedCount = await extractor.extractAndPersist(dreamedIds);
          console.log(`[DreamLoop] 事件提取完成: ${extractedCount} 个新事件`);
        }
      } catch (e: any) {
        console.warn(`[DreamLoop] 事件提取失败: ${e.message}`);
      }
    }

    // Step 4: 过期碎片扫描（TTL 清理）
    const expiredCandidates = await this.fragmentStore.getExpiredCandidates(this.config.ttlDays);
    let expiredCount = 0;
    if (expiredCandidates.length > 0) {
      console.log(`[DreamLoop] 发现 ${expiredCandidates.length} 条过期候选碎片`);
      const idsToExpire: string[] = [];
      for (const frag of expiredCandidates) {
        // 检查是否已被晋升为 Memory
        const memories = await this.memoryStore.getAll();
        const isPromoted = memories.some(m => (m.sourceFragments || []).includes(frag.id));
        if (isPromoted) continue; // 已晋升为 Memory，不删
        // 检查 recallCount
        const stats = await this.signalStore.getSignalStats(frag.id);
        if (stats.recallCount === 0) {
          idsToExpire.push(frag.id);
        }
      }
      if (idsToExpire.length > 0) {
        await this.fragmentStore.markExpired(idsToExpire);
        expiredCount = idsToExpire.length;
        console.log(`[DreamLoop] 标记 ${expiredCount} 条碎片为过期`);
      }
    }

    this.checkpointStore.clear();

    const memoryMdLines = await this.getMemoryMdLineCount();

    return {
      triggered: true,
      pruned: totalDeleted,
      demoted: totalDemoted,
      added: totalAdded,
      deleted: totalDeleted,
      processedFragments: totalProcessed,
      memoryLines: memoryMdLines,
      durationMs: Date.now() - startTime
    };
  }

  /** 关闭资源 */
  close(): void {
    this.eventLogger.close();
  }

  /** 获取事件日志器（供外部如 cron-dream 记录进程生命周期） */
  getEventLogger(): DreamEventLogger {
    return this.eventLogger;
  }

  private async getMemoryMdLineCount(): Promise<number> {
    try {
      const mdPath = this.config.memoryMdPath;
      if (fs.existsSync(mdPath)) {
        const content = fs.readFileSync(mdPath, "utf-8");
        return content.split("\n").length;
      }
    } catch {
      // 忽略错误
    }
    return 0;
  }
}
