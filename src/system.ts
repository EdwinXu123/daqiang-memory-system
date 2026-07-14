/**
 * MemorySystem - 外挂式记忆系统统一入口
 *
 * 使用外观模式(Facade Pattern)封装所有模块
 * 提供简单、统一的 API 接口
 *
 * @example
 * ```typescript
 * const memorySystem = await createMemorySystem();
 * await memorySystem.saveFragment({...});
 * const memories = await memorySystem.retrieve("查询", 10);
 * await memorySystem.dream();
 * ```
 */

import { LanceDBClient } from "./data/lancedb";
import { FragmentStore } from "./data/fragments";
import { FragmentSignalStore } from "./data/fragment-signals";
import { SessionSummaryStore } from "./data/session-summary";
import { MemoryStore } from "./data/memory-store";
import { ArchiveStore } from "./data/archive";
import { MemoryMDStore } from "./data/memory-md";
import { ProfileStore } from "./data/profile";
import { EventStore } from "./data/event-store";
import { EmbeddingService } from "./embedding";
import { HybridRetrieval } from "./retrieval/hybrid";
import { MMRReranker } from "./retrieval/rerank";
import { DreamLoop } from "./dreaming/dreamloop";
import { SessionSummarizer } from "./summarization/session-summarizer";
import { DreamingService } from "./dreaming/consolidate";
import { DreamEventLogger } from "./utils/event-logger";
import { SynapsePruner } from "./dreaming/pruner";
import { OpenClawLLM } from "./dreaming/llm";
import { CronScheduler } from "./cron/scheduler";
import { loadConfig, Config, DEFAULT_CONFIG } from "./config";
import type { DreamResult } from "./dreaming/dreamloop";
import { spawn } from "child_process";
import * as path from "path";
import { isDreamRunning } from "./dreaming/lock";

export interface MemorySystemStats {
  fragmentCount: number;
  memoryCount: number;
  memoryLines: number;
  archiveCount: number;
  shouldDream: boolean;
}

export interface MemorySystemOptions {
  /** 是否自动初始化数据库连接 */
  autoInit?: boolean;
  /** 是否启用 BM25 检索 */
  enableBM25?: boolean;
  /** BM25 配置 */
  bm25Config?: any;
}

const DEFAULT_OPTIONS: Required<MemorySystemOptions> = {
  autoInit: true,
  enableBM25: true,
  bm25Config: {
    k1: 1.5,
    b: 0.75,
    minTermLength: 2
  }
};

export class MemorySystem {
  private db: LanceDBClient;
  private fragments: FragmentStore;
  private memories: MemoryStore;
  private archives: ArchiveStore;
  private memoryMD: MemoryMDStore;
  private embedding: EmbeddingService;
  private retrieval: HybridRetrieval;
  private reranker: MMRReranker;
  private signalStore: FragmentSignalStore;
  private sessionSummaryStore: SessionSummaryStore;
  private profileStore: ProfileStore;
  private eventStore: EventStore;
  private eventExtractor: any; // EventExtractor - lazy loaded to avoid circular deps
  private sessionSummarizer: SessionSummarizer;
  private llmClient: OpenClawLLM;
  private dreamLoop: DreamLoop;
  private cronScheduler: CronScheduler;
  private config: Config;
  private options: Required<MemorySystemOptions>;
  private initialized: boolean = false;
  private dreamSpawnGuardUntil: number = 0;

  /**
   * 创建 MemorySystem 实例
   *
   * @param config - 配置对象(可选,默认从配置文件加载)
   * @param options - 系统选项(可选)
   */
  constructor(config?: Config, options?: MemorySystemOptions) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.config = config || loadConfig();
    console.log(`[MemorySystem] Dreaming 配置加载: scheduledMode=${this.config.dreaming.scheduledMode}, scheduledHour=${this.config.dreaming.scheduledHour}`); // 启动时打印关键阈值,便于定位"配置未生效"

    // 1. 初始化数据库客户端
    this.db = new LanceDBClient({
      dbPath: this.config.storage.dataDir
    });

    // 2. 初始化存储层(Layer 2, 3, 4)
    this.fragments = new FragmentStore(this.db);
    this.memories = new MemoryStore(this.db, {
      maxLines: this.config.dreaming.maxMemoryLines,
      maxTokens: 4000
    });
    this.archives = new ArchiveStore(this.db);  // Layer 3 使用 LanceDB
    this.signalStore = new FragmentSignalStore(this.db);  // 碎片召回信号表
    this.sessionSummaryStore = new SessionSummaryStore(this.db);  // 会话摘要表

    // 用户画像
    this.profileStore = new ProfileStore(this.db);

    // 事件存储
    this.eventStore = new EventStore(this.db);

    // 2.5 初始化 Layer 1(缓存层)并连接到 Layer 2
    this.memoryMD = new MemoryMDStore({
      filePath: this.config.storage.memoryMdPath
    });
    this.memories.setMemoryMDStore(this.memoryMD);
    this.memoryMD.setMemoryStore(this.memories);
    this.memoryMD.setArchiveStore(this.archives);

    // 3. 初始化向量化服务
    this.embedding = new EmbeddingService({
      model: this.config.embedding.model,
      baseURL: this.config.embedding.baseURL,
      dimensions: this.config.embedding.dimension
    });

    // 4. 初始化检索层(Layer 1 + 2 + 3 主力检索 + Layer 4 兜底)
    this.retrieval = new HybridRetrieval(
      this.memories,
      this.archives,
      this.embedding,
      this.memoryMD,
      this.fragments,  // Layer 4 兜底用
      this.options.enableBM25 ? this.options.bm25Config : undefined
    );
    this.reranker = new MMRReranker({
      lambda: this.config.retrieval.mmrLambda,
      limit: this.config.retrieval.topK
    });

    // 5. 初始化做梦整理层
    const llm = new OpenClawLLM();
    this.llmClient = llm;  // 保存引用供 summarizer 使用
    const eventLogger = new DreamEventLogger();
    const dreamingService = new DreamingService(llm, this.embedding, eventLogger);
    const pruner = new SynapsePruner({
      maxMemoryLines: this.config.dreaming.maxMemoryLines,
    });

    this.dreamLoop = new DreamLoop(
      this.fragments,
      this.memories,
      this.archives,
      dreamingService,
      pruner,
      this.signalStore,  // 改造3:传入 signalStore
      {
        scheduledMode: this.config.dreaming.scheduledMode,
        batchSize: parseInt(process.env.DREAM_BATCH_SIZE || "50", 10),
        batchIntervalMs: Math.max(0, (parseInt(process.env.DREAM_BATCH_INTERVAL_SEC || "30", 10) || 30) * 1000), // 使用与 .env 一致的 *_SEC 配置,避免间隔配置看似生效但实际被忽略
        maxMemoryLines: this.config.dreaming.maxMemoryLines,
        scheduledHour: this.config.dreaming.scheduledHour,
        memoryMdPath: this.config.storage.memoryMdPath,
        dataDir: this.config.storage.dataDir,
        dreaming: { ttlDays: this.config.dreaming.ttlDays ?? 180 }
      },
      eventLogger,
      this.eventStore  // 改造4:传入 eventStore 用于事件提取
    );

    // 5.5 初始化会话摘要器（llmClient 已在上面赋值）
    this.sessionSummarizer = new SessionSummarizer(llm);

    // 6. 初始化定时调度器
    this.cronScheduler = new CronScheduler({}, async (job) => {
      // 默认执行函数:根据 job 名称执行对应任务
      if (job.name === "dream") {
        console.log("[MemorySystem] Running scheduled dream job...");
        await this.dream();
      }
    });

    if (this.config.dreaming.scheduledMode === "on") {
      // 定时触发开启时注册 cron 任务
      this.cronScheduler.addJob("dream", "Dream Job", {
        enabled: true,
        schedule: `0 ${this.config.dreaming.scheduledHour} * * *`, // 每天指定时间
        timezone: "Asia/Shanghai",
        maxConcurrent: 1
      });
    }

    // 启动定时调度器(修复:之前漏了)
    this.cronScheduler.start();
  }

  /**
   * 初始化系统(连接数据库)
   * 如果 autoInit 为 true,则在构造函数中自动调用
   */
  async init(): Promise<void> {
    if (this.initialized) {
      console.log("[MemorySystem] Already initialized");
      return;
    }

    try {
      await this.db.connect();
      await this.db.init();

      // 初始化 ProfileStore 表
      await this.profileStore.init();

      // 初始化 EventStore 表
      await this.eventStore.init();

      // 同步 Layer 1 缓存
      await this.memories.syncToLayer1();

      this.initialized = true;
      console.log("[MemorySystem] Initialized successfully");
    } catch (error) {
      console.error("[MemorySystem] Initialization failed:", error);
      throw error;
    }
  }

  /**
   * 检查系统是否已初始化
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * 保存对话碎片到 Layer 4(原始碎片库)
   *
   * @param params - 碎片参数
   * @param params.content - 完整对话内容(用户 + 助手)
   * @param params.sessionId - 会话 ID
   * @param params.from - 发送者
   * @param params.timestamp - 时间戳
   * @returns 碎片 ID
   */
  async saveFragment(params: {
    content: string;
    sessionId: string;
    from: string;
    timestamp: number;
    agent?: string;
  }): Promise<string> {
    this.ensureInitialized();

    try {
      // 截断长内容(nomic-embed-text 最大 512 tokens,约 2000 字符)
      const MAX_CONTENT_LENGTH = 2000;
      if (params.content.length > MAX_CONTENT_LENGTH) {
        console.warn(`[MemorySystem] 内容长度 ${params.content.length} 超过 ${MAX_CONTENT_LENGTH}，已截断`);
      }
      const content = params.content.length > MAX_CONTENT_LENGTH
        ? params.content.slice(0, MAX_CONTENT_LENGTH)
        : params.content;
      const embedding = await this.embedding.embed(content);
      const id = await this.fragments.add({
        ...params,
        content,
        embedding,
        tags: [],
        agent: params.agent,
      });

      return id;
    } catch (error) {
      console.error("[MemorySystem] saveFragment failed:", error);
      throw error;
    }
  }

  /**
   * 检索记忆(混合检索 + MMR 重排序)
   *
   * @param query - 查询文本
   * @param limit - 返回数量限制
   * @returns 记忆内容数组
   */
  async retrieve(query: string, limit: number = 10): Promise<Array<{content: string, agent: string}>> {
    this.ensureInitialized();

    try {
      // 1. 混合检索(向量 + BM25)
      const results = await this.retrieval.retrieve(query, {
        limit: limit * 2,
        useBM25: this.options.enableBM25
      });

      // 2. 生成查询向量
      const queryEmbedding = await this.embedding.embed(query);

      // 3. 批量获取 recall 信号统计(用于 recency 评分)
      const resultIds = results.map(r => r.id);
      const signalStatsMap = await this.signalStore.getSignalStatsBatch(resultIds); // 用批量查询替代 N 次串行查询,降低检索延迟

      // 4. MMR 重排序(含 recency)
      const reranked = this.reranker.rerank(results, queryEmbedding, limit, signalStatsMap);

      // 5. 记录召回信号(各层记各层的 ID,过滤 L1 章节标题)
      if (reranked.length > 0) {
        const signals = reranked
          .filter(r => (r as any).layer !== 1)  // 过滤 L1(MD 章节标题)
          .map(r => ({
            fragmentId: r.id,
            query,
            relevanceScore: (r as any).score ?? 0.5,
            sessionKey: "current"
          }));

        if (signals.length > 0) {
          this.signalStore.addBatch(signals).catch(err => {
            console.error("[MemorySystem] record signals failed:", err);
          });
        }
      }

      // 6. L3 被搜到 → 恢复回 L2（等完成再返回，避免连接提前关闭）
      const layer3Results = reranked.filter(r => (r as any).layer === 3);
      await Promise.all(layer3Results.map(r =>
        this.restoreFromLayer3(r).catch(err => {
          console.error("[MemorySystem] L3 恢复失败:", err);
        })
      ));

      // 7. 路 B:L4 兜底搜到的碎片 → 即时晋级 L2（等完成再返回，避免连接提前关闭）
      const layer4Results = reranked.filter(r => (r as any).layer === 4);
      await Promise.all(layer4Results.map(r =>
        this.promoteFragmentFromLayer4(r).catch(err => {
          console.error("[MemorySystem] L4 即时晋级失败:", err);
        })
      ));

      // 7. 返回记忆内容（含 agent 标签）
      return reranked.map(r => ({
        content: r.content,
        agent: (r as any).agent ?? "unknown"
      }));
    } catch (error) {
      console.error("[MemorySystem] retrieve failed:", error);
      throw error;
    }
  }

  /**
   * L3 被搜到时恢复回 L2(异步,不阻塞检索)
   */
  private async restoreFromLayer3(archive: any): Promise<void> {
    try {
      // 检查是否已存在 L2
      const existingInL2 = await this.memories.getById(archive.id);
      if (existingInL2) {
        return;  // 已恢复过了
      }

      // 写入 L2(保留原评分)
      let embedding = archive.embedding;
      if (!embedding || embedding.length === 0) {
        embedding = await this.embedding.embed(archive.content);
      }

      await this.memories.add({
        content: archive.content,
        embedding,
        score: archive.score || 5,
        sourceFragments: archive.sourceFragments || []
      });

      // 从 L3 删除(一条记忆只存在于 L2 或 L3)
      await this.archives.delete(archive.id);

      // 同步到 L1 缓存
      await this.memories.syncToLayer1();

      console.log(`[MemorySystem] L3 恢复回 L2: ${archive.id}`);
    } catch (error) {
      console.error(`[MemorySystem] restoreFromLayer3 失败:`, error);
    }
  }

  /**
   * 路 B:L4 碎片被兜底搜到时即时晋级 L2(异步,不做 LLM 摘要)
   */
  private async promoteFragmentFromLayer4(fragment: any): Promise<void> {
    try {
      // 1. 生成 embedding
      let embedding = fragment.embedding;
      if (!embedding || embedding.length === 0) {
        embedding = await this.embedding.embed(fragment.content);
      }

      // 2. 直接写入 L2(用原文,不做 LLM 摘要,默认 5 分)
      await this.memories.add({
        content: fragment.content,
        embedding,
        score: 5,
        sourceFragments: [fragment.id]
      });

      // 3. 标记碎片为 dreamed(幂等,重复执行无害)
      await this.fragments.markDreamed([fragment.id]);

      // 同步到 L1 缓存
      await this.memories.syncToLayer1();

      console.log(`[MemorySystem] 路 B 即时晋级: ${fragment.id} → L2(兜底搜到)`);
    } catch (error) {
      console.error(`[MemorySystem] promoteFragmentFromLayer4 失败:`, error);
    }
  }

  /**
   * 直接运行 Dream(不走独立进程,用于 cron-dream.ts 内部调用)
   * 区别于 dream() 方法:dream() 会 spawn 独立进程,runDream() 直接执行
   * @param force 跳过定时检查，强制执行（用于 cron 触发）
   */
  async runDream(force = false): Promise<DreamResult> {
    return await this.dreamLoop.run(force);
  }

  /**
   * 触发做梦整理(独立进程执行,不阻塞当前 session)
   *
   * 会在独立进程中运行 dream,不影响主对话响应
   *
   * @returns 做梦结果(如果是独立进程,返回占位结果)
   */
  async dream(): Promise<DreamResult> {
    if (this.isDreamProcessRunning()) {
      console.log("[MemorySystem] 做梦进程正在运行,拒绝重复触发");
      return {
        triggered: false,
        pruned: 0,
        demoted: 0,
        added: 0,
        deleted: 0,
        processedFragments: 0,
        memoryLines: 0,
        durationMs: 0
      };
    }

    // 检查是否应该触发
    const shouldRun = await this.dreamLoop.shouldTrigger();
    if (!shouldRun) {
      return {
        triggered: false,
        pruned: 0,
        demoted: 0,
        added: 0,
        deleted: 0,
        processedFragments: 0,
        memoryLines: 0,
        durationMs: 0
      };
    }

    // Spawn 独立进程执行 Dream,不阻塞当前 session
    // 不再检查 trigger 文件:依赖 cron 的 maxConcurrent: 1 防止重复触发
    // 依赖 checkpoint 实现断点续传,进程被杀掉后下次自动恢复
    const execPath = process.execPath;  // node.exe 路径
    const scriptPath = path.join(__dirname, "cron-dream.js");
    const cwd = process.cwd();

    console.log("[MemorySystem] Spawning dream in isolated process...");
    this.dreamSpawnGuardUntil = Date.now() + 15_000; // 触发后短暂窗口内禁止再次触发,覆盖子进程尚未来得及写锁文件的竞态

    const child = spawn(execPath, [scriptPath], {
      cwd,
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        DREAM_LOCK_FILE: this.config.storage.lockFilePath
      }
    });

    child.unref();  // 允许父进程退出而不等待子进程

    // 立即返回,不等待子进程完成
    return {
      triggered: true,
      pruned: 0,
      demoted: 0,
      added: 0,
      deleted: 0,
      processedFragments: 0,
      memoryLines: 0,
      durationMs: 0
    };
  }

  /**
   * 重跑所有碎片:清除所有 dreamed 标记后触发 dream
   * 用于用修复后的代码重新处理历史碎片
   */
  async redreamAll(): Promise<{ cleared: number; triggered: boolean }> {
    // 1. 获取所有碎片,筛选出已做梦的
    const table = await this.db.getFragmentsTable();
    const all = await (table as any).query().where('is_dreamed = true').limit(100000).toArray();
    const dreamedIds = all.map((r: any) => r.id);

    console.log(`[MemorySystem] redreamAll: 找到 ${dreamedIds.length} 条已做梦碎片,清除 dreamed 标记...`);

    // 2. 清除 dreamed 标记(删除 + 重新插入空 tags)
    if (dreamedIds.length > 0) {
      await this.fragments.resetDreamTags(dreamedIds);
    }

    // 3. 验证状态
    const undreamed = await this.fragments.getUndreamedCount();
    console.log(`[MemorySystem] redreamAll: 重置完成，undreamed=${undreamed}`);

    // 4. 触发 dream（定时触发会在下次 cron 执行，也可手动触发）
    console.log(`[MemorySystem] redreamAll: 触发做梦...`);
    await this.dream();
    return { cleared: dreamedIds.length, triggered: true };
  }

  /**
   * 获取 MEMORY.md 内容(Layer 1)
   *
   * @returns MEMORY.md 的 Markdown 内容
   */
  async getMemoryMarkdown(): Promise<string> {
    this.ensureInitialized();

    try {
      return await this.memories.toMarkdown();
    } catch (error) {
      console.error("[MemorySystem] getMemoryMarkdown failed:", error);
      throw error;
    }
  }

  /**
   * 获取系统统计信息
   *
   * @returns 统计信息对象
   */
  async getStats(): Promise<MemorySystemStats> {
    this.ensureInitialized();

    try {
      const memories = await this.memories.getAll();
      const memoryLines = memories.reduce(
        (sum, m) => sum + m.content.split("\n").length, 0
      );

      return {
        fragmentCount: await this.fragments.count(),
        memoryCount: await this.memories.count(),
        memoryLines,
        archiveCount: (await this.archives.getAll()).length,
        shouldDream: await this.dreamLoop.shouldTrigger()
      };
    } catch (error) {
      console.error("[MemorySystem] getStats failed:", error);
      throw error;
    }
  }

  /**
   * 判断是否应该触发做梦
   *
   * @returns 是否应该触发
   */
  async shouldDream(): Promise<boolean> {
    this.ensureInitialized();

    try {
      return await this.dreamLoop.shouldTrigger();
    } catch (error) {
      console.error("[MemorySystem] shouldDream failed:", error);
      throw error;
    }
  }

  /**
   * 获取所有记忆
   *
   * @returns 所有记忆数组
   */
  async getAllMemories(): Promise<any[]> {
    this.ensureInitialized();

    try {
      return await this.memories.getAll();
    } catch (error) {
      console.error("[MemorySystem] getAllMemories failed:", error);
      throw error;
    }
  }

  /**
   * 获取最近的碎片
   *
   * @param limit - 数量限制
   * @returns 碎片数组
   */
  async getRecentFragments(limit: number = 100): Promise<any[]> {
    this.ensureInitialized();

    try {
      return await this.fragments.getRecent(limit);
    } catch (error) {
      console.error("[MemorySystem] getRecentFragments failed:", error);
      throw error;
    }
  }

  /**
   * 获取所有归档
   *
   * @returns 归档数组
   */
  async getAllArchives(): Promise<any[]> {
    this.ensureInitialized();

    try {
      return await this.archives.getAll();
    } catch (error) {
      console.error("[MemorySystem] getAllArchives failed:", error);
      throw error;
    }
  }

  /**
   * 同步 BM25 索引
   * 当记忆数据发生变化时调用
   */
  async syncBM25Index(): Promise<void> {
    this.ensureInitialized();

    try {
      if (this.options.enableBM25) {
        await this.retrieval.syncBM25Index();
        console.log("[MemorySystem] BM25 index synced");
      }
    } catch (error) {
      console.error("[MemorySystem] syncBM25Index failed:", error);
      throw error;
    }
  }

  /**
   * 获取配置
   */
  getConfig(): Config {
    return this.config;
  }

  /**
   * 获取系统状态
   */
  getStatus(): {
    initialized: boolean;
    config: Config;
    options: MemorySystemOptions;
    cronSchedulerRunning: boolean;
  } {
    return {
      initialized: this.initialized,
      config: this.config,
      options: this.options,
      cronSchedulerRunning: this.cronScheduler.isRunning()
    };
  }

  /**
   * 关闭系统(释放资源)
   */
  /** 获取 DreamLoop（用于外部访问事件日志器） */
  getDreamLoop(): DreamLoop {
    return this.dreamLoop;
  }

  /**
   * 生成会话摘要（供 hook 在 session 结束时调用）
   * @param messages session 消息列表
   * @param sessionId 关联的 session ID
   * @param durationSecs 对话时长（秒）
   * @param startAt 开始时间戳
   */
  async generateSessionSummary(
    messages: Array<{ role: string; text: string; timestamp?: number }>,
    sessionId: string,
    durationSecs: number,
    startAt: number
  ): Promise<{ summary: string; topics: string[]; isImportant: boolean } | null> {
    const result = await this.sessionSummarizer.summarize(messages, sessionId, durationSecs, startAt);
    if (!result) return null;

    // 尝试生成 embedding
    let embedding: number[] | undefined;
    try {
      const emb = await this.embedding.embed(result.summary);
      embedding = emb;
    } catch {
      // embedding 失败不影响摘要本身
    }

    // 存储到 session_summaries 表
    await this.sessionSummaryStore.add(
      {
        content: result.summary,
        sessionId,
        messageCount: messages.length,
        durationSecs,
        startAt,
        endAt: startAt + durationSecs * 1000,
        topics: result.topics,
        isImportant: result.isImportant,
      },
      embedding
    );

    return {
      summary: result.summary,
      topics: result.topics,
      isImportant: result.isImportant,
    };
  }

  /**
   * 获取会话摘要统计
   */
  async getSessionSummaryStats(): Promise<{ totalCount: number }> {
    return this.sessionSummaryStore.getStats();
  }

  async close(): Promise<void> {
    try {
      // 停止定时调度器
      await this.cronScheduler.stop();

      // 关闭 DreamLoop（包括事件日志器）
      this.dreamLoop.close();

      // 关闭数据库
      await this.db.close();
      this.initialized = false;
      console.log("[MemorySystem] Closed");
    } catch (error) {
      console.error("[MemorySystem] close failed:", error);
      throw error;
    }
  }

  /**
   * 确保系统已初始化
   */
  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new Error(
        "MemorySystem not initialized. Call init() first or set autoInit: true in options."
      );
    }
  }

  /**
   * 运行时刷新做梦相关配置,支持 .env / memory-config.json 热更新
   */
  private refreshDreamingConfig(): void {
    const latest = loadConfig();
    const prev = this.config.dreaming;
    const next = latest.dreaming;

    this.config = {
      ...this.config,
      dreaming: next
    };
    this.dreamLoop.updateTriggerConfig({
      scheduledMode: next.scheduledMode,
      scheduledHour: next.scheduledHour
    });

    if (
      prev.scheduledMode !== next.scheduledMode ||
      prev.scheduledHour !== next.scheduledHour
    ) {
      console.log(`[MemorySystem] Dreaming 配置热更新: scheduledMode ${prev.scheduledMode}->${next.scheduledMode}, scheduledHour ${prev.scheduledHour}->${next.scheduledHour}`);
    }
  }

  private isDreamProcessRunning(): boolean {
    if (Date.now() < this.dreamSpawnGuardUntil) return true;
    return isDreamRunning(this.config.storage.lockFilePath);
  }

  // ==================== ProfileStore API ====================

  /**
   * 获取用户画像 facets（按类型）
   */
  async getProfileFacets(type?: string): Promise<any[]> {
    this.ensureInitialized();
    if (type) {
      return await this.profileStore.getByType(type as any);
    }
    return await this.profileStore.getActive();
  }

  /**
   * 渲染用户画像为 Markdown 上下文
   */
  async getProfileContext(): Promise<string> {
    this.ensureInitialized();
    const facets = await this.profileStore.getActive();
    return this.profileStore.renderContext(facets);
  }

  /**
   * 手动设置 facet 的用户状态
   */
  async setProfileFacetState(key: string, userState: "auto" | "pinned" | "forgotten"): Promise<void> {
    this.ensureInitialized();
    await this.profileStore.setUserState(key, userState);
  }

  /**
   * 从现有 Memories 中批量提取并更新画像
   */
  async rebuildProfileFromMemories(): Promise<number> {
    this.ensureInitialized();
    const memories = await this.memories.getAll();
    return await this.profileStore.extractAndUpsertFromMemories(memories);
  }

  /**
   * 清理低稳定性 facets
   */
  async pruneLowStability(threshold?: number): Promise<number> {
    this.ensureInitialized();
    return await this.profileStore.pruneBelowStability(threshold ?? 0.3);
  }

  // ==================== EventStore API ====================

  /**
   * 获取事件（按类型）
   */
  async getEvents(type?: string, limit: number = 50): Promise<any[]> {
    this.ensureInitialized();
    if (type) {
      return await this.eventStore.getByType(type as any);
    }
    const all = await this.eventStore.getByType("fact");
    const decisions = await this.eventStore.getByType("decision");
    const commitments = await this.eventStore.getByType("commitment");
    const preferences = await this.eventStore.getByType("preference");
    return [...all, ...decisions, ...commitments, ...preferences].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  /**
   * 搜索事件
   */
  async searchEvents(query: string, limit: number = 20): Promise<any[]> {
    this.ensureInitialized();
    return await this.eventStore.search(query, limit);
  }

  /**
   * 渲染事件为 Markdown
   */
  async getEventSummary(): Promise<string> {
    this.ensureInitialized();
    const all = await this.getEvents(undefined, 100);
    return this.eventStore.renderEvents(all);
  }

  /**
   * 从碎片中提取事件并持久化
   * @param fragmentIds 碎片 ID 列表
   */
  async extractEventsFromFragments(fragmentIds: string[]): Promise<number> {
    this.ensureInitialized();
    // Lazy load EventExtractor to avoid circular import
    const { EventExtractor } = await import("./dreaming/event-extractor");
    if (!this.eventExtractor) {
      this.eventExtractor = new EventExtractor(this.eventStore, this.fragments);
    }
    return await this.eventExtractor.extractAndPersist(fragmentIds);
  }

  private isDreamProcessRunning(): boolean {
    if (Date.now() < this.dreamSpawnGuardUntil) return true;
    return isDreamRunning(this.config.storage.lockFilePath);
  }
}

/**
 * 创建并初始化 MemorySystem 实例(工厂函数)
 *
 * @param config - 配置对象(可选)
 * @param options - 系统选项(可选)
 * @returns 初始化后的 MemorySystem 实例
 */
export async function createMemorySystem(
  config?: Config,
  options?: MemorySystemOptions
): Promise<MemorySystem> {
  const system = new MemorySystem(config, options);

  if (options?.autoInit !== false) {
    await system.init();
  }

  return system;
}

/**
 * 创建 MemorySystem 单例(用于全局共享)
 */
let singletonInstance: MemorySystem | null = null;

/**
 * 获取或创建 MemorySystem 单例
 *
 * @param config - 配置对象(可选,仅在首次创建时使用)
 * @param options - 系统选项(可选)
 * @returns MemorySystem 实例
 */
export async function getMemorySystem(
  config?: Config,
  options?: MemorySystemOptions
): Promise<MemorySystem> {
  if (!singletonInstance) {
    singletonInstance = await createMemorySystem(config, options);
  }
  return singletonInstance;
}

/**
 * 重置 MemorySystem 单例(用于测试或重新初始化)
 */
export function resetMemorySystemSingleton(): void {
  singletonInstance = null;
}

