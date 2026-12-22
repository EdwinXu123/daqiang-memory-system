/**
 * 事件提取器 - EventExtractor
 *
 * 从对话碎片中自动提取关键事件：
 * - fact: 事实（身份、地点、工作等）
 * - decision: 决策（技术选型、方案决定等）
 * - commitment: 承诺（截止日期、计划等）
 * - preference: 偏好（语言、工具、风格等）
 * - question: 问题（用户问过什么）
 * - foresight: 预见（未来计划、预期等）
 *
 * 第一版只做启发式模式匹配，不开 LLM。
 */

import { FragmentStore } from "../data/fragments";
import { EventStore, type Event } from "../data/event-store";
import { EVENT_PATTERNS, type EventType } from "../data/event-patterns";

// ---- 主类 ----

export interface ExtractedEvent {
  eventType: EventType;
  content: string;
  subject?: string;
  timestampRef?: string;
  confidence: number;
  /** 这条事件真正来自哪个碎片（用于 sourceFragmentIds 归属） */
  sourceFragmentId?: string;
}

export class EventExtractor {
  constructor(
    private eventStore: EventStore,
    private fragmentStore: FragmentStore
  ) {}

  /**
   * 从单条文本中提取事件
   */
  extractHeuristic(text: string): ExtractedEvent[] {
    const events: ExtractedEvent[] = [];

    for (const [type, patterns] of Object.entries(EVENT_PATTERNS) as [EventType, RegExp[]][]) {
      for (const pattern of patterns) {
        let match: RegExpMatchArray | null;
        const regex = new RegExp(pattern.source, pattern.flags);

        // 加 g 标志确保 lastIndex 正常推进，防止非全局匹配时无限循环
        const gRegex = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');
        let iterations = 0;
        while ((match = gRegex.exec(text)) !== null) {
          iterations++;
          // 防止正则回溯/空匹配导致的无限循环（最多 1000 次）
          if (iterations > 1000) {
            console.warn(`[EventExtractor] 正则 ${gRegex.source} 迭代超限，跳过`);
            break;
          }
          // 提取完整上下文（前后各 100 字符）
          const startIdx = Math.max(0, match.index! - 100);
          const endIdx = Math.min(text.length, match.index! + match[0].length + 100);
          const context = text.substring(startIdx, endIdx).trim();

          // 过滤太短的内容
          if (context.length < 5) continue;

          events.push({
            eventType: type,
            content: context,
            confidence: this._computeConfidence(type, match),
          });
        }
      }
    }

    return events;
  }

  /**
   * 从多个碎片中提取事件
   */
  async extractFromFragments(fragmentIds: string[]): Promise<ExtractedEvent[]> {
    const allEvents: ExtractedEvent[] = [];

    for (const id of fragmentIds) {
      const frag = await this.fragmentStore.getById(id);
      if (!frag || !frag.content) continue;

      allEvents.push(...this.extractFromRecord(frag));
    }

    return allEvents;
  }

  /**
   * 从已取好的碎片记录提取（不访问数据库）。
   * 调用方可以一次投影查询拿全量，避免逐条 getById 的 N 次往返。
   */
  extractFromRecords(records: Array<{ id: string; content: string; sessionId: string; timestamp: number }>): ExtractedEvent[] {
    const allEvents: ExtractedEvent[] = [];
    for (const r of records) {
      if (!r.content) continue;
      allEvents.push(...this.extractFromRecord(r));
    }
    return allEvents;
  }

  private extractFromRecord(frag: { id: string; content: string; sessionId: string; timestamp: number }): ExtractedEvent[] {
    const events = this.extractHeuristic(frag.content);
    for (const e of events) {
      e.subject = frag.sessionId;
      e.timestampRef = new Date(frag.timestamp).toISOString();
      e.sourceFragmentId = frag.id;
    }
    return events;
  }

  /**
   * 提取并持久化事件
   * 去重后写入 EventStore
   */
  async extractAndPersist(fragmentIds: string[]): Promise<number> {
    const events = await this.extractFromFragments(fragmentIds);

    // 过滤低置信度事件
    const highConfEvents = events.filter(e => e.confidence >= 0.6);

    return this.persistEvents(highConfEvents, fragmentIds.length);
  }

  /** 把已提取的高置信事件去重写入 EventStore，返回写入条数 */
  async persistEvents(highConfEvents: ExtractedEvent[], fragmentCount: number): Promise<number> {
    if (highConfEvents.length === 0) return 0;

    // 去重添加
    const persisted: Omit<Event, "id">[] = highConfEvents.map(e => ({
      eventType: e.eventType,
      content: e.content,
      subject: e.subject,
      timestampRef: e.timestampRef,
      confidence: e.confidence,
      // 归属到真正产出该事件的碎片，而不是整批前 5 条
      sourceFragmentIds: e.sourceFragmentId ? [e.sourceFragmentId] : [],
      createdAt: Date.now(),
    }));

    await this.eventStore.addBatch(persisted);
    console.log(`[EventExtractor] Extracted and persisted ${persisted.length} events from ${fragmentCount} fragments`);
    return persisted.length;
  }

  /**
   * 按类型过滤事件
   */
  filterByType(events: ExtractedEvent[], type: EventType): ExtractedEvent[] {
    return events.filter(e => e.eventType === type);
  }

  /**
   * 渲染事件为 Markdown
   */
  renderEvents(events: ExtractedEvent[]): string {
    if (events.length === 0) return "";

    const lines: string[] = ["--- Recent Events ---"];

    const groups: Record<string, ExtractedEvent[]> = {};
    for (const e of events) {
      if (!groups[e.eventType]) groups[e.eventType] = [];
      groups[e.eventType].push(e);
    }

    const typeLabels: Record<string, string> = {
      fact: "📌 Facts",
      decision: "✅ Decisions",
      commitment: "🤝 Commitments",
      preference: "💡 Preferences",
      question: "❓ Questions",
      foresight: "🔮 Foresights",
    };

    for (const [type, evts] of Object.entries(groups)) {
      lines.push(`\n### ${typeLabels[type] || type}`);
      for (const e of evts.slice(0, 10)) {
        lines.push(`- ${e.content.substring(0, 120)}... (conf: ${(e.confidence * 100).toFixed(0)}%)`);
      }
    }

    return lines.join("\n");
  }

  // ---- 私有方法 ----

  /**
   * 计算事件置信度
   * 基于匹配模式和捕获组数量
   */
  private _computeConfidence(type: EventType, match: RegExpMatchArray): number {
    // 基础分
    let score = 0.5;

    // 有捕获组加分
    if (match.length > 1) score += 0.15;

    // 长内容加分
    if (match[0].length > 20) score += 0.1;
    if (match[0].length > 50) score += 0.1;

    // 决策和承诺更可靠
    if (type === "decision") score += 0.1;
    if (type === "commitment") score += 0.1;

    // 上限 0.95
    return Math.min(0.95, score);
  }
}
