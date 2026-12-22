/**
 * Layer 1 - 热内存缓存 (DREAM_MEMORY.md)
 * 
 * 特点：
 * - 基于文件的内存缓存
 * - 快速读写
 * - 支持 Markdown 格式
 * - 作为 Layer 2 (MemoryStore) 的缓存层
 * 
 * 设计原则：
 * - 不是独立的存储层，而是 Layer 2 的视图
 * - 数据从 Layer 2 同步，不独立维护
 * - 用于加速高频访问
 * 
 * 使用场景：
 * - 高频访问的记忆
 * - 需要快速检索的上下文
 * - 临时缓存
 */

import { readFileSync, writeFileSync, existsSync, renameSync } from "fs";
import { join, dirname } from "path";
import { MemoryStore } from "./memory-store";
import type { ArchiveStore } from "./archive";
import type { Memory } from "./memory";

/**
 * 把内容行拼成正文，并去掉尾部的 Markdown 分隔线（---）。
 * toMarkdown 在每条记忆之间写 `---`，解析时它会落进上一条正文，
 * save→load 往返后正文尾部就多一条分隔线。
 */
function stripTrailingSeparator(lines: string[]): string {
  const trimmed = [...lines];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === "---") {
    trimmed.pop();
  }
  return trimmed.join("\n").trim();
}


export interface HotMemory {
  id: string;
  content: string;
  score: number;
  tags: string[];
  accessCount: number;      // 访问次数
  lastAccessed: number;     // 最后访问时间
  createdAt: number;        // 创建时间
  updatedAt: number;        // 更新时间
}

export interface MemoryMDConfig {
  filePath?: string;        // DREAM_MEMORY.md 文件路径
  maxMemories?: number;     // 最大记忆条数，默认 100（注意：这是「条数」；
                            // 文件「行数」上限是 Pruner 的 maxMemoryTextLines，默认 200 行，两者口径不同）
  autoSave?: boolean;       // 是否自动保存，默认 true
}

const DEFAULT_CONFIG: Required<MemoryMDConfig> = {
  filePath: join(dirname(__dirname), "DREAM_MEMORY.md"),
  maxMemories: 100,
  autoSave: true
};

export class MemoryMDStore {
  private cache: Map<string, HotMemory> = new Map();
  private config: Required<MemoryMDConfig>;
  private dirty: boolean = false;  // 是否有未保存的更改
  private memoryStore: MemoryStore | null = null;  // Layer 2 引用
  private archiveStore: ArchiveStore | null = null;  // Layer 3 引用（被挤出的写入归档）
  private saveTimer: NodeJS.Timeout | null = null;  // 防抖定时器
  private readonly SAVE_DEBOUNCE_MS = 5000;  // 5秒防抖

  constructor(config: MemoryMDConfig = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 设置 Layer 2 引用（用于缓存同步）
   */
  setMemoryStore(store: MemoryStore): void {
    this.memoryStore = store;
  }

  /**
   * 设置 Layer 3 引用（被挤出的记忆写入归档）
   */
  setArchiveStore(store: ArchiveStore): void {
    this.archiveStore = store;
  }

  /**
   * 从 Layer 2 同步数据到缓存
   * 这是缓存层的核心方法
   */
  async syncFromLayer2(): Promise<void> {
    if (!this.memoryStore) {
      console.warn("[MemoryMD] Layer 2 not set, cannot sync");
      return;
    }

    try {
      // 从 Layer 2 获取所有记忆（失效的排除：它们只是留给溯源，不该进热缓存）
      const memories = (await this.memoryStore.getAll()).filter(m => !m.invalidAt);
      
      const now = Date.now();
      const dayAgo = now - 24 * 60 * 60 * 1000;

      // 按评分降序
      const sortedByScore = [...memories].sort((a, b) => (b.score || 5) - (a.score || 5));

      // 24h 内新产生的记忆（按 createdAt），再从其中取评分 Top 30
      const recentNew = memories
        .filter(m => (m.createdAt || m.updatedAt || 0) >= dayAgo)
        .sort((a, b) => (b.score || 5) - (a.score || 5));

      // 旧 cache 按 accessCount 排序（高频优先），保留跨同步访问计数
      const oldFrequent = [...this.cache.entries()]
        .sort((a, b) => b[1].accessCount - a[1].accessCount)
        .slice(0, 20);

      const idSet = new Set<string>();
      const selected: Memory[] = [];

      // 1. 先装 24h 新记忆 Top 30
      for (const mem of recentNew) {
        if (idSet.has(mem.id)) continue;
        selected.push(mem);
        idSet.add(mem.id);
        if (selected.length >= this.config.maxMemories) break;
      }

      // 2. 装 L1 历史高频 Top 20（跳过已在 L1 的）
      for (const [oldId] of oldFrequent) {
        if (idSet.has(oldId)) continue;
        const original = sortedByScore.find(m => m.id === oldId);
        if (!original) continue;  // 已从 L2 删除，跳过
        selected.push(original);
        idSet.add(oldId);
        if (selected.length >= this.config.maxMemories) break;
      }

      // 3. 用全量 Top 50 补满（跳过已选的）
      for (const mem of sortedByScore) {
        if (idSet.has(mem.id)) continue;
        selected.push(mem);
        idSet.add(mem.id);
        if (selected.length >= this.config.maxMemories) break;
      }

      // 快照旧缓存（用于后续判断哪些被挤出了）
      const oldCache = new Map(this.cache);

      // 转换为 HotMemory 格式，保留跨同步 accessCount
      this.cache.clear();
      for (const memory of selected) {
        const createdAt = memory.createdAt || Date.now();
        const updatedAt = memory.updatedAt || createdAt;
        // 从旧缓存继承 accessCount，跨同步不重置
        const prev = oldCache.get(memory.id);
        this.cache.set(memory.id, {
          id: memory.id,
          content: memory.content,
          score: memory.score || 5,
          tags: memory.tags || [],
          accessCount: prev?.accessCount ?? 0,
          lastAccessed: prev?.lastAccessed ?? Date.now(),
          createdAt,
          updatedAt
        });
      }
      
      // 注意：被挤出 L1 的记忆不需要归档。
      // L1 只是热缓存窗口，原件仍在 L2 且照常可检索；以前这里会往 L3 复制副本，
      // 结果 L3 堆了 500 多条影子，检索时和 L2 重复命中、回捞时空转。
      // L3 只应由真正的降级（容量治理）和失效归档写入。
      
      console.log(`[MemoryMD] Synced ${this.cache.size} memories from Layer 2 (最近24h新记忆${recentNew.length}条，选中${idSet.size}条)`);
      
      // 自动保存
      if (this.config.autoSave) {
        this.save();
      }
    } catch (error) {
      console.error("[MemoryMD] Sync failed:", (error as Error).message);
      throw error;
    }
  }

  /**
   * 加载 DREAM_MEMORY.md 文件（仅用于初始化或恢复）
   */
  load(): void {
    const filePath = this.config.filePath;
    
    if (!existsSync(filePath)) {
      console.log(`[MemoryMD] 文件不存在，等待从 Layer 2 同步：${filePath}`);
      return;
    }

    try {
      const content = readFileSync(filePath, "utf-8");
      this.parseMarkdown(content);
      console.log(`[MemoryMD] 已加载 ${this.cache.size} 条记忆`);
    } catch (error) {
      console.error("[MemoryMD] 加载失败:", (error as Error).message);
      this.cache.clear();
    }
  }

  /**
   * 获取 DREAM_MEMORY.md 原始内容（用于 Layer 1 BM25 检索）
   */
  async getMarkdownContent(): Promise<string> {
    const filePath = this.config.filePath;
    
    if (!existsSync(filePath)) {
      return "";
    }

    try {
      return readFileSync(filePath, "utf-8");
    } catch {
      return "";
    }
  }

  /**
   * 解析 Markdown 格式的记忆
   */
  private parseMarkdown(content: string): void {
    this.cache.clear();
    
    const lines = content.split("\n");
    let currentMemory: Partial<HotMemory> | null = null;
    let inContent = false;
    let contentLines: string[] = [];

    for (const line of lines) {
      // 检测记忆开始
      const memoryMatch = line.match(/^## 🧠 记忆：(.+)$/);
      if (memoryMatch) {
        // 保存上一个记忆
        if (currentMemory && currentMemory.id) {
          currentMemory.content = stripTrailingSeparator(contentLines);
          this.cache.set(currentMemory.id, currentMemory as HotMemory);
        }
        
        // 开始新记忆
        currentMemory = {
          id: memoryMatch[1].trim(),
          content: "",
          score: 5,
          tags: [],
          accessCount: 0,
          lastAccessed: Date.now(),
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        inContent = true;
        contentLines = [];
        continue;
      }

      // 解析元数据
      if (inContent && currentMemory) {
        // 分可能是小数（0.85），只匹配整数会在 L1 ↔ L2 round-trip 时把它抹平成整数
        const scoreMatch = line.match(/^\*\*评分\*\*:\s*(\d+(?:\.\d+)?)/);
        if (scoreMatch) {
          currentMemory.score = parseFloat(scoreMatch[1]);
          continue;
        }

        const tagsMatch = line.match(/^\*\*标签\*\*:\s*(.+)$/);
        if (tagsMatch) {
          currentMemory.tags = tagsMatch[1].split(",").map(t => t.trim());
          continue;
        }

        const accessMatch = line.match(/^\*\*访问次数\*\*:\s*(\d+)/);
        if (accessMatch) {
          currentMemory.accessCount = parseInt(accessMatch[1]);
          continue;
        }

        // 收集内容行
        if (!line.startsWith("**") && line.trim() !== "") {
          contentLines.push(line);
        }
      }
    }

    // 保存最后一个记忆
    if (currentMemory && currentMemory.id) {
      currentMemory.content = stripTrailingSeparator(contentLines);
      this.cache.set(currentMemory.id, currentMemory as HotMemory);
    }
  }

  /**
   * 保存记忆到 DREAM_MEMORY.md 文件
   */
  save(): void {
    const markdown = this.toMarkdown();
    // 原子写：先写临时文件再 rename。直接覆盖时中途崩溃/磁盘满会留下被截断的 L1 文件。
    const tmpPath = `${this.config.filePath}.tmp-${process.pid}`;
    writeFileSync(tmpPath, markdown, "utf-8");
    renameSync(tmpPath, this.config.filePath);
    this.dirty = false;
    console.log(`[MemoryMD] 已保存 ${this.cache.size} 条记忆到 ${this.config.filePath}`);
  }

  /**
   * 立即落盘待写的修改（防抖定时器还没触发时用，例如 system.close()）
   */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.dirty) {
      this.save();
    }
  }

  /**
   * 生成 Markdown 格式
   */
  toMarkdown(): string {
    const lines: string[] = [
      "# 🧠 热记忆存储 (Layer 1)",
      "",
      `**更新时间**: ${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`,
      `**记忆数量**: ${this.cache.size}`,
      `**最大容量**: ${this.config.maxMemories}`,
      "",
      "---",
      ""
    ];

    // 按评分和访问次数排序
    const sortedMemories = Array.from(this.cache.values())
      .sort((a, b) => {
        // 先按评分，再按访问次数
        if (b.score !== a.score) return b.score - a.score;
        return b.accessCount - a.accessCount;
      });

    for (const memory of sortedMemories) {
      lines.push(`## 🧠 记忆：${memory.id}`, "");
      lines.push(`**评分**: ${memory.score}`);
      lines.push(`**标签**: ${memory.tags.join(", ")}`);
      lines.push(`**访问次数**: ${memory.accessCount}`);
      lines.push(`**最后访问**: ${new Date(memory.lastAccessed).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`);
      lines.push("");
      lines.push(memory.content);
      lines.push("");
      lines.push("---");
      lines.push("");
    }

    if (sortedMemories.length === 0) {
      lines.push("*暂无记忆*");
      lines.push("");
    }

    return lines.join("\n");
  }

  /**
   * 获取记忆
   */
  get(id: string): HotMemory | null {
    const memory = this.cache.get(id);
    if (memory) {
      memory.accessCount++;
      memory.lastAccessed = Date.now();
      this.dirty = true;
      // 防抖写盘：5秒内多次 access 只触发一次写盘
      this.scheduleSave();
    }
    return memory || null;
  }

  /**
   * 防抖写盘调度
   */
  private scheduleSave(): void {
    if (!this.config.autoSave) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = setTimeout(() => {
      // 定时器回调里的异常没人接：磁盘满/没权限会让整个进程退出（gateway 一起死）
      try {
        this.save();
      } catch (e: any) {
        console.error(`[MemoryMD] 自动保存失败（保留脏标记，下次再试）: ${e?.message ?? e}`);
      }
      this.saveTimer = null;
    }, this.SAVE_DEBOUNCE_MS);
    // 不让一个待写的防抖定时器把进程吊着不退出；内容不会丢（flush/close 会立即落盘）
    this.saveTimer.unref?.();
  }

  /**
   * 查询所有记忆（从缓存读取）
   */
  getAll(): HotMemory[] {
    return Array.from(this.cache.values())
      .sort((a, b) => b.lastAccessed - a.lastAccessed);
  }

  /**
   * 清空所有记忆
   */
  clear(): void {
    this.cache.clear();
    this.dirty = true;
    
    if (this.config.autoSave) {
      this.save();
    }
  }

  /**
   * 获取统计信息
   */
  getStats(): {
    totalMemories: number;
    totalAccessCount: number;
    avgScore: number;
    tags: Record<string, number>;
  } {
    const memories = this.getAll();
    const totalAccessCount = memories.reduce((sum, m) => sum + m.accessCount, 0);
    const avgScore = memories.length > 0 ? memories.reduce((sum, m) => sum + m.score, 0) / memories.length : 0; // 空集合返回 0，避免 NaN 传播到调用方
    
    const tags: Record<string, number> = {};
    for (const memory of memories) {
      for (const tag of memory.tags) {
        tags[tag] = (tags[tag] || 0) + 1;
      }
    }

    return {
      totalMemories: memories.length,
      totalAccessCount,
      avgScore,
      tags
    };
  }
}

/**
 * 创建 MemoryMDStore 实例
 */
export function createMemoryMDStore(config?: MemoryMDConfig): MemoryMDStore {
  return new MemoryMDStore(config);
}

