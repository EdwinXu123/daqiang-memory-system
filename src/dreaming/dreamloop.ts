/**
 * 做梦调度核心 - DreamLoop
 *
 * 负责判断何时触发做梦,以及执行做梦流程
 */

import { FragmentStore } from "../data/fragments";
import { MemoryStore } from "../data/memory-store";
import { ArchiveStore } from "../data/archive";
import { DreamingService } from "./consolidate";
import { normalizeForCompare, isDuplicateContent } from "../utils/content-normalize";
import { SynapsePruner } from "./pruner";
import { FragmentSignalStore } from "../data/fragment-signals";
import { EventStore } from "../data/event-store";
import { ProfileStore } from "../data/profile";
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
  maxMemoryTextLines: number;
  /** 最大 token 数 */
  maxTokens?: number;
  /** 定时触发：小时（0-23） */
  scheduledHour?: number;
  /** MEMORY.md 文件路径（绝对路径） */
  memoryMdPath?: string;
  /** data 目录（用于 checkpoint 存储） */
  dataDir?: string;
  /** 碎片过期天数 */
  ttlDays?: number;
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
  private config: DreamConfig;
  private checkpointStore: CheckpointStore;
  private eventLogger: DreamEventLogger;
  private eventStore?: EventStore;
  private profileStore?: ProfileStore;

  constructor(
    private fragmentStore: FragmentStore,
    private memoryStore: MemoryStore,
    private archiveStore: ArchiveStore,
    private dreamingService: DreamingService,
    private pruner: SynapsePruner,
    private signalStore: FragmentSignalStore,
    config: DreamConfig,
    eventLogger?: DreamEventLogger,
    eventStore?: EventStore,
    profileStore?: ProfileStore
  ) {
    this.config = {
      scheduledMode: config.scheduledMode ?? "on",
      maxMemoryTextLines: config.maxMemoryTextLines,
      batchSize: config.batchSize ?? 50,
      batchIntervalMs: config.batchIntervalMs ?? Math.max(0, (parseInt(process.env.DREAM_BATCH_INTERVAL_SEC || "30", 10) || 30) * 1000),
      scheduledHour: config.scheduledHour ?? 3,
      memoryMdPath: config.memoryMdPath ?? "MEMORY.md",
      dataDir: config.dataDir ?? path.dirname(config.memoryMdPath ?? "MEMORY.md"),
      ttlDays: config.ttlDays ?? 180
    };
    this.checkpointStore = new CheckpointStore(config.dataDir ?? path.dirname(config.memoryMdPath ?? "MEMORY.md"));
    this.eventLogger = eventLogger ?? new DreamEventLogger(this.config.dataDir);
    this.eventStore = eventStore;
    this.profileStore = profileStore;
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
    let totalPruned = 0;
    let totalDeleted = 0;
    const BATCH_SIZE = this.config.batchSize ?? 50;
    // 游标是 >=（避免同毫秒碎片被跳过），所以同一批可能被重复取到。
    // 本轮试过的 id 记下来，避免同一批无限循环；跨轮仍会重试。
    const attemptedIds = new Set<string>();

    // 游标只单调前进，而碎片的时间戳不一定递增（历史会话回填、外部调用方自定义 timestamp）。
    // 在游标之后才写入、但时间戳更旧的碎片会被 `timestamp >= cursor` 永久跳过。
    // 所以本轮开头先用「<= 游标」反向扫一遍补齐，扫空后再转入正常的前向分页。
    let catchUpMode = lastProcessedTimestamp > 0;

    // ---- 硬性保护：防止 LanceDB 持续故障时进程永久挂死并占着锁 ----
    // 历史上出过：进程挂一夜、锁不释放、后续几天的做梦全被静默拒绝
    const MAX_CONSECUTIVE_FAILURES = Math.max(1, parseInt(process.env.DREAM_MAX_CONSECUTIVE_FAILURES || "5", 10));
    const MAX_DURATION_MS = Math.max(1, parseInt(process.env.DREAM_MAX_DURATION_MIN || "45", 10)) * 60 * 1000;
    let consecutiveFailures = 0;
    let abortedEarly = false;

    // 循环处理所有未做梦的碎片（每批独立容错，失败不影响其他批次）
    while (true) {
      // 总时长保护：超时提前收工，checkpoint 保留给下次续传
      const elapsedMs = Date.now() - startTime;
      if (elapsedMs > MAX_DURATION_MS) {
        console.error(
          `[DreamLoop] 已运行 ${Math.round(elapsedMs / 60000)} 分钟，超过上限 ${Math.round(MAX_DURATION_MS / 60000)} 分钟，提前结束（checkpoint 保留）`
        );
        abortedEarly = true;
        break;
      }
      // getUndreamed 也纳入 try 保护：若查询超时/报错（如 LanceDB 全表扫描 hang），
      // 异常不会冒泡导致整个 run() 崩溃，而是继续重试或等待，避免"只跑两批就停止"的问题。
      let fragments: import("../data/fragments").Fragment[] = [];
      try {
        const queryStart = Date.now();
        fragments = await this.fragmentStore.getUndreamed(
          BATCH_SIZE,
          lastProcessedTimestamp || undefined,  // 用时间游标跳过已处理碎片，undefined 时从头开始
          true,
          catchUpMode ? "before" : "after"     // 开头先反向补齐「迟到但更旧」的碎片
        );
        // LanceDB limit 偶发失效的二次兜底
        if (fragments.length > BATCH_SIZE) {
          console.log(`[DreamLoop] getUndreamed 返回 ${fragments.length} 条（超 BATCH_SIZE=${BATCH_SIZE}），JS 层截断`);
          fragments = fragments.slice(0, BATCH_SIZE);
        }
        // 游标 >= 带来的重复：本轮已试过的碎片不再重试
        fragments = fragments.filter(f => !attemptedIds.has(f.id));
        if (fragments.length === 0) {
          if (catchUpMode) {
            // 更旧的那段已扫空（或都已试过），转入正常的前向分页
            catchUpMode = false;
            continue;
          }
          console.log(`[DreamLoop] 游标处只剩本轮已处理过的碎片，结束本轮`);
          break;
        }
        fragments.forEach(f => attemptedIds.add(f.id));
        this.eventLogger.queryFragments(fragments.length, Date.now() - queryStart);

        // prompt 长度保护：summarize 模板约 600 chars + 每条碎片约 200 chars
        // Qwen3.5-4B context window ≈ 32K tokens ≈ ~128K chars
        // 安全上限取 50K chars（留足余量）。
        // 超限时只处理「能放下的前缀」，其余留到下一批：绝不能截断内容后再 markDreamed，
        // 那会把碎片尾部永久丢掉、还以为处理过了。
        const MAX_PROMPT_CHARS = 50000;
        const estimatedPromptChars = 600 + fragments.reduce((sum, f) => sum + f.content.length, 0);
        if (estimatedPromptChars > MAX_PROMPT_CHARS) {
          let budget = MAX_PROMPT_CHARS - 600;
          const fitting: typeof fragments = [];
          for (const f of fragments) {
            if (fitting.length > 0 && f.content.length > budget) break;
            fitting.push(f);
            budget -= f.content.length;
          }
          console.log(
            `[DreamLoop] prompt 过长（估计 ${estimatedPromptChars} chars），本批只处理前 ${fitting.length}/${fragments.length} 条，其余留待下一批（不截断内容）`
          );
          fragments = fitting;
        }
      } catch (e: any) {
        consecutiveFailures++;
        console.error(
          `[DreamLoop] getUndreamed 查询失败(连续第 ${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES} 次): ${String(e?.message ?? "")}`
        );
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          console.error(`[DreamLoop] 连续失败达上限，放弃本轮。checkpoint 保留，下次自动续传`);
          abortedEarly = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, this.config.batchIntervalMs));
        continue; // 继续下一轮循环重试
      }

      // 查询成功 → 重置失败计数
      consecutiveFailures = 0;

      if (fragments.length === 0) {
        console.log('[DreamLoop] 所有碎片已处理完毕');
        break;
      }

      batchCount++;
      const lastFragment = fragments[fragments.length - 1]; // 用于 checkpoint 和失败跳过
      this.eventLogger.batchStart(batchCount, fragments.length);
      console.log(`[DreamLoop] 本批待处理: ${fragments.length} 条未做梦碎片（最早时间戳: ${fragments[0].timestamp}）`);

      try {
        const memories = await this.memoryStore.getAll();
        const consolidated = await this.dreamingService.consolidate(fragments, memories);

        // 零产出守卫：非空碎片经 summarize 重试仍 0 条 → 打 zero_output 留痕，推进 cursor 后继续，
        // 不标 is_failed、不 park：这批碎片保留为「未做梦」，下一轮会自动重试（最早优先），
        // 既不会在同一轮里死循环，也不会因为一次 LLM 故障让整夜停摆、必须人工恢复。
        if (consolidated.length === 0) {
          console.warn(`[DreamLoop] 第 ${batchCount} 批 ${fragments.length} 条碎片产出 0 条记忆（重试后仍为空），保留待重试并推进 cursor`);
          this.eventLogger.zeroOutput(batchCount, fragments.length, `zero memories after retries, keep undreamed for retry`);
          // 记一次失败（指数冷却 1/2/4/8 天，达到上限才永久作废）：既保证以后会重试，
          // 又不会让同一批每轮都排在最前面、把后面的碎片饿死。
          try {
            await this.fragmentStore.markFailed(fragments.map(f => f.id));
          } catch (markErr: any) {
            console.warn(`[DreamLoop] markFailed 失败（下一轮仍会重试同一批）: ${markErr.message}`);
          }
          this.eventLogger.batchEnd(batchCount, 0, fragments.length);
          totalProcessed += fragments.length;
          if (lastFragment) {
            // 补齐模式下这批可能比游标更旧：游标只能前进，不能回退
            lastProcessedTimestamp = Math.max(lastProcessedTimestamp, lastFragment.timestamp);
            if (!this.checkpointStore.save({
              lastProcessedTimestamp,
              lastProcessedId: lastFragment.id,
              batchCount,
              totalProcessed,
              startedAt: Date.now(),
              updatedAt: Date.now()
            })) {
              console.warn("[DreamLoop] checkpoint 未保存：本轮若中断会从头重跑");
            }
          }
          await new Promise(resolve => setTimeout(resolve, this.config.batchIntervalMs));
          continue;
        }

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
          this.config.maxMemoryTextLines,
          newMemoryIds
        );
        // pruner 只返回留下哪些；被筛掉的数量在这里算（本轮新记忆候选 - 留下的）
        totalPruned += Math.max(0, newMemoryIds.size - toKeep.length);

        // 新旧时效检查（valid_at / invalid_at）：新事实取代旧说法时，把旧的标失效而不是两条并存。
        // 只标不删：检索默认不再召回，留 7 天供溯源后由 Step 2.85 归档到 L3。
        // 注意：这里只收集，真正的 markInvalid 放到本批新记忆写完并落库之后执行。
        // 先标失效再写新记忆，一旦新记忆被查重跳过或写入失败，这条事实就新旧都不在有效集合里。
        const supersededIds = new Set<string>();
        const supersededToInvalidate: Array<{ id: string; reason: string }> = [];
        if (toKeep.length > 0 && memories.length > 0) {
          try {
            const superseded = await this.dreamingService.resolveSuperseded(toKeep, memories);
            for (const s of superseded) {
              supersededIds.add(s.id);
              supersededToInvalidate.push({ id: s.id, reason: s.reason });
            }
          } catch (e: any) {
            console.warn(`[DreamLoop] 新旧时效检查失败（不影响本轮做梦）: ${e.message}`);
          }
        }

        // 查重（2026-10-24 改严）：原先只比 content.substring(0, 100) —— 长内容前 100 字不同就
        // 放行（漏判），前 100 字相同但后半段不同又会被误杀。现在归一化后比全文 + 子串近似。
        // 已失效/本轮刚被取代的旧记忆不参与查重：它们马上要被归档，不能再挡住替代它们的新事实
        // （否则新旧两条可能都不在有效集合里）。
        const existingNormContents = memories
          .filter(m => !m.invalidAt && !supersededIds.has(m.id))
          .map(m => normalizeForCompare(m.content));
        const existingNormSet = new Set(existingNormContents);
        const addedThisBatchNorm: string[] = [];
        let addedThisBatch = 0;
        let skippedExisting = 0;
        let skippedInternal = 0;
        for (const memory of toKeep) {
          const contentKey = normalizeForCompare(memory.content);
          if (!contentKey) continue;

          // Set 精确命中走 O(1)；未命中才做子串近似比对
          const isDupExisting = existingNormSet.has(contentKey) ||
            existingNormContents.some(e => isDuplicateContent(contentKey, e));
          if (isDupExisting) {
            skippedExisting++;
            this.eventLogger.l2Skip(batchCount, `duplicate with L2: ${memory.content.substring(0, 30)}...`, 1);
            continue;
          }

          const isDupInBatch = addedThisBatchNorm.some(e => isDuplicateContent(contentKey, e));
          if (isDupInBatch) {
            skippedInternal++;
            this.eventLogger.l2Skip(batchCount, `duplicate in batch: ${memory.content.substring(0, 30)}...`, 1);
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
          addedThisBatchNorm.push(contentKey);
        }
        this.eventLogger.l2Add(batchCount, addedThisBatch, skippedExisting + skippedInternal);

        // 新记忆已写完（或被查重跳过，事实仍在库里），现在才让被取代的旧说法失效。
        for (const s of supersededToInvalidate) {
          await this.memoryStore.markInvalid(s.id);
          console.log(`[DreamLoop] 旧记忆已失效: ${s.id}（${s.reason}）`);
        }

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

        // markDreamed 成功后才更新 checkpoint（同样只前进不回退）
        lastProcessedTimestamp = Math.max(lastProcessedTimestamp, lastFragment.timestamp);
        if (!this.checkpointStore.save({
          lastProcessedTimestamp,
          lastProcessedId: lastFragment.id,
          batchCount,
          totalProcessed,
          startedAt: Date.now(),
          updatedAt: Date.now()
        })) {
          console.warn("[DreamLoop] checkpoint 未保存：本轮若中断会从头重跑");
        }

        totalAdded += addedThisBatch;
        this.eventLogger.l2Write(addedThisBatch, `skip_existing=${skippedExisting}, skip_internal=${skippedInternal}`);
        this.eventLogger.batchEnd(batchCount, addedThisBatch, fragments.length);
        console.log(`[DreamLoop] 本批完成: 处理${fragments.length}碎片 → 新增${addedThisBatch}记忆 (跳过 ${skippedExisting} 条L2重复, ${skippedInternal} 条本批重复)`);
      } catch (error: any) {
        // 处理失败：不推进 cursor、不保存 checkpoint，直接结束本轮。
        // 旧行为是推进 cursor 后继续：一旦本轮早停，checkpoint 保留，本批未处理的碎片就会被
        // `timestamp > cursor` 永久跳过。现在下一轮从上一个成功位置重试。
        // 同时必须 markFailed：否则这批发永远处于「立即可取」，指数冷却和重试上限形同虚设，
        // 一个毒批次会让管线每天都卡在同一处、后面的碎片全部饿死。
        console.error(`[DreamLoop] 本批处理失败 (${fragments.length} 碎片)，结束本轮，下次从上一成功位置重试: ${error.message}`);
        try {
          await this.fragmentStore.markFailed(fragments.map(f => f.id));
        } catch (markErr: any) {
          console.error(`[DreamLoop] markFailed 也失败（下一轮仍会重试同一批）: ${markErr.message}`);
        }
        this.eventLogger.batchEnd(batchCount, 0, 0);
        abortedEarly = true;
        break;
      }

      console.log(`[DreamLoop] 本批完成，等待 ${((this.config.batchIntervalMs ?? 3000) / 1000)} 秒后继续下一批...`);
      // 让出事件循环，给 GC 回收中间对象的机会
      await new Promise(resolve => setTimeout(resolve, this.config.batchIntervalMs));
      // 提示 V8 尝试回收（仅建议，不保证执行）
      if (global.gc) global.gc();
    }

    // 提前终止（超时 / 连续失败）：跳过事件提取和过期清理，保留 checkpoint 给下次续传
    if (abortedEarly) {
      console.log('[DreamLoop] 本轮提前终止：跳过事件提取与过期清理，checkpoint 已保留');
      return {
        triggered: true,
        pruned: totalPruned,
        demoted: totalDemoted,
        added: totalAdded,
        deleted: totalDeleted,
        processedFragments: totalProcessed,
        memoryLines: await this.getMemoryMdLineCount(),
        durationMs: Date.now() - startTime
      };
    }

    // Step 2.8: L2 容量治理 —— 超过上限时把「低分 + 够老 + 久未召回」的记忆降级到 L3
    // 注意：降级不是删除。L3 仍在检索范围内，被搜到时 restoreFromLayer3() 会自动把它升回 L2。
    try {
      const L2_MAX_COUNT = Math.max(100, parseInt(process.env.DREAM_L2_MAX_COUNT || "2000", 10));
      const L2_DEMOTE_BATCH = Math.max(1, parseInt(process.env.DREAM_L2_DEMOTE_BATCH || "200", 10));
      const currentMemories = await this.memoryStore.getAll();

      if (currentMemories.length > L2_MAX_COUNT) {
        const allIds = currentMemories.map(m => m.id);
        const statsMap = await this.signalStore.getSignalStatsBatch(allIds);
        const selected = this.pruner.selectDemotions(currentMemories, statsMap, {
          maxCount: L2_MAX_COUNT,
          batchLimit: L2_DEMOTE_BATCH,
          minAgeDays: 30,
          maxScore: 5,
        });

        // 近重复分组（借鉴 MemoryBear「合并式遗忘」）：同一组只降级多余的说法，代表留在 L2。
        // 避免把同一件事降级 N 次、L3 堆满近重复。
        const { toArchive, kept, mergedInto } = this.pruner.partitionNearDuplicates(selected, 0.92);

        // 但近重复合并只是「优化的降级顺序」，不是上限的替代品：
        // 合并后如果仍然超过 L2_MAX_COUNT，必须继续降级代表，否则上限形同虚设
        // （候选彼此都不相似时，一条都不会降）。
        let toDemote = toArchive;
        const stillOver = currentMemories.length - toDemote.length - L2_MAX_COUNT;
        if (stillOver > 0) {
          const extra = [...kept]
            .sort((a, b) => ((a.score ?? 0) - (b.score ?? 0)) || ((a.createdAt ?? 0) - (b.createdAt ?? 0)))
            .slice(0, Math.max(0, Math.min(stillOver, L2_DEMOTE_BATCH - toDemote.length)));
          if (extra.length > 0) {
            toDemote = toDemote.concat(extra);
            console.log(
              `[DreamLoop] 近重复合并后仍超限 ${stillOver} 条，追加降级 ${extra.length} 条代表`
            );
          }
        }

        for (const mem of toDemote) {
          const mergedIntoId = mergedInto.get(mem.id);
          try {
            await this.archiveStore.add({
              id: mem.id, // 复用原 ID：回滚/去重都能对上
              content: mem.content,
              embedding: mem.embedding || new Array(1024).fill(0),
              score: mem.score,
              originalScore: mem.score,
              reason: mergedIntoId
                ? `L2 容量治理：近重复，已并入 ${mergedIntoId}`
                : "L2 容量治理：低分且久未召回",
              sourceFragments: mem.sourceFragments,
            });
            await this.memoryStore.delete(mem.id);
            totalDemoted++;
          } catch (e: any) {
            console.warn(`[DreamLoop] 降级失败 ${mem.id}: ${e.message}`);
          }
        }
        if (mergedInto.size > 0) {
          console.log(
            `[DreamLoop] 近重复合并：${mergedInto.size} 条降级记忆是重复说法，已标注并入的代表（代表仍在 L2）`
          );
        }
        if (totalDemoted > 0) {
          console.log(
            `[DreamLoop] L2 容量治理：降级 ${totalDemoted} 条到 L3（治理前 ${currentMemories.length} 条 / 上限 ${L2_MAX_COUNT}）`
          );
        }
      }
    } catch (e: any) {
      console.warn(`[DreamLoop] L2 容量治理失败（不影响本轮做梦）: ${e.message}`);
    }

    // Step 2.85: 失效记忆归档 —— 被新事实取代的旧记忆在 L2 留一段宽限期供溯源，然后搬去 L3
    try {
      const GRACE_DAYS = Math.max(0, parseInt(process.env.DREAM_INVALID_GRACE_DAYS || "7", 10));
      const cutoff = Date.now() - GRACE_DAYS * 86400_000;
      const invalid = await this.memoryStore.listInvalid();
      let archived = 0;
      for (const mem of invalid) {
        if (!mem.invalidAt || mem.invalidAt > cutoff) continue;
        if (mem.isPermanent) continue;
        try {
          if (this.archiveStore) {
            await this.archiveStore.add({
              id: mem.id,
              content: mem.content,
              embedding: mem.embedding || new Array(1024).fill(0),
              score: mem.score,
              originalScore: mem.score,
              reason: "已失效：被新事实取代（valid_at/invalid_at）",
              sourceFragments: mem.sourceFragments,
            });
          }
          await this.memoryStore.delete(mem.id);
          archived++;
        } catch (e: any) {
          console.warn(`[DreamLoop] 失效记忆归档失败 ${mem.id}: ${e.message}`);
        }
      }
      if (archived > 0) {
        console.log(`[DreamLoop] 失效记忆归档：${archived} 条搬去 L3（宽限 ${GRACE_DAYS} 天）`);
      }
    } catch (e: any) {
      console.warn(`[DreamLoop] 失效记忆归档失败（不影响本轮做梦）: ${e.message}`);
    }

    // Step 3: 事件提取 — 从所有已处理的碎片中提取 fact/decision/commitment/preference/question/foresight
    if (this.eventStore && totalProcessed > 0) {
      try {
        const { EventExtractor } = await import("./event-extractor");
        const extractor = new EventExtractor(this.eventStore, this.fragmentStore);
        // 一次投影查询取 dreamed=true 的碎片（不读向量、不逐条回表）
        const dreamedFrags = await this.fragmentStore.getDreamedLight();
        if (dreamedFrags.length > 0) {
          const events = extractor.extractFromRecords(dreamedFrags).filter(e => e.confidence >= 0.6);
          const extractedCount = await extractor.persistEvents(events, dreamedFrags.length);
          console.log(`[DreamLoop] 事件提取完成: ${extractedCount} 个新事件`);

          // Step 3b: 将 fact/decision/preference 类型的事件 upsert 到 ProfileStore
          if (this.profileStore && extractedCount > 0) {
            try {
              const facts = await this.eventStore.getByType("fact");
              const decisions = await this.eventStore.getByType("decision");
              const preferences = await this.eventStore.getByType("preference");
              const allEvents = [...facts, ...decisions, ...preferences];
              const facets = allEvents.map(e => ({
                facetType: e.eventType === "decision" ? "preference" : (e.eventType as any),
                key: `${e.eventType}/${e.content.substring(0, 50)}`,
                value: e.content,
                confidence: e.confidence,
              }));
              if (facets.length > 0) {
                await this.profileStore.upsertBatch(facets);
                console.log(`[DreamLoop] ProfileStore 更新: ${facets.length} 个 facets`);
              }
            } catch (pe: any) {
              console.warn(`[DreamLoop] ProfileStore 更新失败: ${pe.message}`);
            }
          }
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

      // 预加载所有 L2 记忆，构建已晋升碎片 ID 集合（避免循环内全表扫描）
      const allMemories = await this.memoryStore.getAll();
      const promotedFragmentIds = new Set<string>();
      for (const m of allMemories) {
        for (const fid of (m.sourceFragments || [])) {
          promotedFragmentIds.add(fid);
        }
      }
      // L3 归档记忆同样是这些碎片的下游产物：只看 L2 会把已归档记忆的来源碎片误判成无用
      try {
        const archived = await this.archiveStore.getAll();
        for (const a of archived) {
          for (const fid of (a.sourceFragments || [])) {
            promotedFragmentIds.add(fid);
          }
        }
      } catch (e: any) {
        console.warn(`[DreamLoop] 读取 L3 失败，TTL 豁免本轮只覆盖 L2: ${e.message}`);
      }

      // 批量获取信号统计（替代循环内单次查询）
      const candidateIds = expiredCandidates.map(f => f.id);
      const signalStatsBatch = await this.signalStore.getSignalStatsBatch(candidateIds);

      const idsToExpire: string[] = [];
      for (const frag of expiredCandidates) {
        // 检查是否已被晋升为 Memory
        if (promotedFragmentIds.has(frag.id)) continue;
        // 检查 recallCount（批量查询结果）
        const stats = signalStatsBatch.get(frag.id) ?? { recallCount: 0 };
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

    // Step 5: 物理删除已过期较久的碎片（释放 LanceDB 表大小和内存）
    // cleanupAgeDays=90：过期标记后至少90天才物理删除，确保不会误删刚被晋升为记忆的碎片
    // 注意：不能放在「本轮发现过期候选」的 if 里，否则没有新候选的轮次永远不会清理旧的过期碎片。
    const DELETE_EXPIRED_AGE_DAYS = 90;
    try {
      const deletedCount = await this.fragmentStore.deleteExpiredFragments(DELETE_EXPIRED_AGE_DAYS);
      if (deletedCount > 0) {
        totalDeleted += deletedCount;
        console.log(`[DreamLoop] 物理删除 ${deletedCount} 条过期碎片`);
      }
    } catch (e: any) {
      console.warn(`[DreamLoop] 物理删除过期碎片失败: ${e.message}`);
    }

    this.checkpointStore.clear();

    const memoryMdLines = await this.getMemoryMdLineCount();

    return {
      triggered: true,
      pruned: totalPruned,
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
      const mdPath = this.config.memoryMdPath ?? "DREAM_MEMORY.md";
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
