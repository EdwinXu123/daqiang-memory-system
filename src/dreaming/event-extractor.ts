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
import { EventStore, Event, EventType } from "../data/event-store";

// ---- 启发式模式 ----

const EVENT_PATTERNS: Record<EventType, RegExp[]> = {
  fact: [
    /\bi['']m (?:based in|located in|living in) ([^\.,\n]+)/gi,
    /\bi['']m a (?:software|full-stack|backend|frontend|data|machine learning|AI)[^\.,\n]*/gi,
    /\bmy name is ([^\.,\n]+)/gi,
    /\bI live in ([^\.,\n]+)/gi,
    /\bI work at ([^\.,\n]+)/gi,
  ],
  decision: [
    /\blet['']s go with ([^\.,\n]+)/i,
    /\bi['']ve decided (?:to|on) ([^\.,\n]+)/i,
    /\bwe decided (?:to|on) ([^\.,\n]+)/i,
    /\bthe decision is ([^\.,\n]+)/i,
    /\bgoing with ([^\.,\n]+)/i,
    /\bwe chose ([^\.,\n]+)/i,
  ],
  commitment: [
    /\bby friday ([^\.,\n]+)/i,
    /\bby monday ([^\.,\n]+)/i,
    /\bdeadline is ([^\.,\n]+)/i,
    /\bi will ([^\.,\n]+)/i,
    /\bi['']ll ([^\.,\n]+)/i,
    /\bi promise ([^\.,\n]+)/i,
    /\bI['']m going to ([^\.,\n]+)/i,
  ],
  preference: [
    /\bi prefer ([^\.,\n]+)/i,
    /\bi like ([^\.,\n]+)/i,
    /\bi love ([^\.,\n]+)/i,
    /\bi hate ([^\.,\n]+)/i,
    /\bmy favorite ([^\.,\n]+)/i,
    /\bi usually ([^\.,\n]+)/i,
    /\bI always use ([^\.,\n]+)/i,
  ],
  question: [
    /\bhow do i ([^\?]+)/i,
    /\bhow can i ([^\?]+)/i,
    /\bwhat['']s the best ([^\?]+)/i,
    /\bwhich one ([^\?]+)/i,
    /\bcan you help me with ([^\?]+)/i,
  ],
  foresight: [
    /\bi think (?:will|probably going to) ([^\.,\n]+)/i,
    /\bprobably going to ([^\.,\n]+)/i,
    /\bmight need to ([^\.,\n]+)/i,
    /\bI['']m planning to ([^\.,\n]+)/i,
  ],
};

// ---- 主类 ----

export interface ExtractedEvent {
  eventType: EventType;
  content: string;
  subject?: string;
  timestampRef?: string;
  confidence: number;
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

        while ((match = regex.exec(text)) !== null) {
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

      const events = this.extractHeuristic(frag.content);
      for (const e of events) {
        e.subject = frag.sessionId;
        e.timestampRef = new Date(frag.timestamp).toISOString();
      }
      allEvents.push(...events);
    }

    return allEvents;
  }

  /**
   * 提取并持久化事件
   * 去重后写入 EventStore
   */
  async extractAndPersist(fragmentIds: string[]): Promise<number> {
    const events = await this.extractFromFragments(fragmentIds);

    // 过滤低置信度事件
    const highConfEvents = events.filter(e => e.confidence >= 0.6);

    if (highConfEvents.length === 0) return 0;

    // 去重添加
    const persisted: Omit<Event, "id">[] = highConfEvents.map(e => ({
      eventType: e.eventType,
      content: e.content,
      subject: e.subject,
      timestampRef: e.timestampRef,
      confidence: e.confidence,
      sourceFragmentIds: fragmentIds.slice(0, 5),
      createdAt: Date.now(),
    }));

    await this.eventStore.addBatch(persisted);
    console.log(`[EventExtractor] Extracted and persisted ${persisted.length} events from ${fragmentIds.length} fragments`);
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
