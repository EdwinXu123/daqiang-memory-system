/**
 * 事件存储 - EventStore
 *
 * 持久化从对话中提取的事件，支持按类型/时间段查询。
 * 用于回答"我之前做的所有决定"、"我承诺过什么"等问题。
 *
 * 数据来源：EventExtractor 从碎片中自动提取
 */

import type { LanceDBClient } from "./lancedb";

// ---- 类型定义 ----

export type EventType = "fact" | "decision" | "commitment" | "preference" | "question" | "foresight";

export interface Event {
  id: string;
  eventType: EventType;
  content: string;
  subject?: string;
  timestampRef?: string;
  confidence: number;
  sourceFragmentIds: string[];
  createdAt: number;
}

// ---- 启发式提取模式 ----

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
  ],
  commitment: [
    /\bby friday ([^\.,\n]+)/i,
    /\bby monday ([^\.,\n]+)/i,
    /\bdeadline is ([^\.,\n]+)/i,
    /\bi will ([^\.,\n]+)/i,
    /\bi['']ll ([^\.,\n]+)/i,
    /\bi promise ([^\.,\n]+)/i,
  ],
  preference: [
    /\bi prefer ([^\.,\n]+)/i,
    /\bi like ([^\.,\n]+)/i,
    /\bi love ([^\.,\n]+)/i,
    /\bi hate ([^\.,\n]+)/i,
    /\bmy favorite ([^\.,\n]+)/i,
    /\bi usually ([^\.,\n]+)/i,
  ],
  question: [
    /\bhow do i ([^\?]+)/i,
    /\bhow can i ([^\?]+)/i,
    /\bwhat['']s the best ([^\?]+)/i,
    /\bwhich one ([^\?]+)/i,
  ],
  foresight: [
    /\bi think (?:will|probably going to) ([^\.,\n]+)/i,
    /\bprobably going to ([^\.,\n]+)/i,
    /\bmight need to ([^\.,\n]+)/i,
  ],
};

// ---- 主类 ----

export class EventStore {
  constructor(private db: LanceDBClient) {}

  /**
   * 初始化 events 表
   */
  async init(): Promise<void> {
    try {
      await this.db.openTable("events");
      console.log("[EventStore] events table already exists");
    } catch {
      const conn = await this.db["conn"];
      if (!conn) throw new Error("LanceDB not connected");

      const dummyRow = {
        id: "00000000-0000-0000-0000-000000000000",
        event_type: "fact",
        content: "x",
        subject: null,
        timestamp_ref: null,
        confidence: 0.5,
        source_fragment_ids_json: JSON.stringify([]),
        created_at: 0,
      };

      const { makeArrowTable } = await import("@lancedb/lancedb");
      const { Schema, Field, Utf8, Float32, Int64, List } = await import("apache-arrow");

      const schema = new Schema([
        new Field("id", new Utf8(), false),
        new Field("event_type", new Utf8(), false),
        new Field("content", new Utf8(), false),
        new Field("subject", new Utf8(), true),
        new Field("timestamp_ref", new Utf8(), true),
        new Field("confidence", new Float32(), false),
        new Field("source_fragment_ids_json", new Utf8(), false),
        new Field("created_at", new Int64(), false),
      ]);

      const arrowTable = makeArrowTable([dummyRow], { schema });
      const table = await conn.createTable("events", arrowTable);
      await table.delete("id = '00000000-0000-0000-0000-000000000000'");
      console.log("[EventStore] Created events table");
    }
  }

  /**
   * 添加单个事件（带去重）
   * 去重键：eventType + content hash
   */
  async add(event: Omit<Event, "id">): Promise<string> {
    const table = await this.db.openTable("events");
    const id = crypto.randomUUID();

    // 检查重复
    const existing = await this.getByContentHash(event.eventType, event.content);
    if (existing) {
      console.log(`[EventStore] Duplicate event skipped: ${event.eventType} → ${event.content.substring(0, 50)}...`);
      return existing.id;
    }

    await (table as any).add([{
      id,
      event_type: event.eventType,
      content: event.content,
      subject: event.subject || null,
      timestamp_ref: event.timestampRef || null,
      confidence: event.confidence,
      source_fragment_ids_json: JSON.stringify(event.sourceFragmentIds),
      created_at: event.createdAt,
    }]);

    console.log(`[EventStore] Added event: ${event.eventType} — "${event.content.substring(0, 60)}..."`);
    return id;
  }

  /**
   * 批量添加事件
   */
  async addBatch(events: Omit<Event, "id">[]): Promise<string[]> {
    const ids: string[] = [];
    for (const e of events) {
      ids.push(await this.add(e));
    }
    return ids;
  }

  /**
   * 按 ID 获取事件
   */
  async getById(id: string): Promise<Event | null> {
    const table = await this.db.openTable("events");
    const results = await table.query().where(`id = '${id}'`).limit(1).toArray();
    return results.length > 0 ? this._parseEvent(results[0]) : null;
  }

  /**
   * 按类型获取所有事件
   */
  async getByType(eventType: EventType): Promise<Event[]> {
    const table = await this.db.openTable("events");
    const results = await table.query()
      .where(`event_type = '${eventType}'`)
      .toArray();
    return results.map((r: any) => this._parseEvent(r))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * 全文搜索事件
   */
  async search(query: string, limit: number = 20): Promise<Event[]> {
    const table = await this.db.openTable("events");
    const results = await table.query()
      .where(`content LIKE '%${query.replace(/'/g, "''")}%'`)
      .limit(limit)
      .toArray();
    return results.map(r => this._parseEvent(r));
  }

  /**
   * 获取事件总数
   */
  async count(): Promise<number> {
    const table = await this.db.openTable("events");
    const raw = await table.query().where("true").toArray();
    return raw.length;
  }

  /**
   * 清理过期事件（超过 N 天且低置信度）
   */
  async cleanupOldEvents(daysThreshold: number = 365, confidenceThreshold: number = 0.5): Promise<number> {
    const table = await this.db.openTable("events");
    const cutoff = Date.now() - daysThreshold * 24 * 60 * 60 * 1000;

    const oldRows = await table.query()
      .where(`created_at < ${cutoff} AND confidence < ${confidenceThreshold}`)
      .toArray();

    if (oldRows.length === 0) return 0;

    const idsToRemove = oldRows.map((r: any) => r.id);
    const idList = idsToRemove.map((id: string) => `'${id}'`).join(",");
    await (table as any).delete(`id IN (${idList})`);

    console.log(`[EventStore] Cleaned up ${idsToRemove.length} old low-confidence events`);
    return idsToRemove.length;
  }

  /**
   * 渲染事件为 Markdown 格式
   */
  renderEvents(events: Event[]): string {
    if (events.length === 0) return "";

    const lines: string[] = ["--- Extracted Events ---"];

    // 按类型分组
    const groups: Record<string, Event[]> = {};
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
        const date = new Date(e.createdAt).toLocaleDateString("zh-CN");
        lines.push(`- [${date}] ${e.content} (confidence: ${(e.confidence * 100).toFixed(0)}%)`);
      }
    }

    return lines.join("\n");
  }

  // ---- 私有方法 ----

  private _parseEvent(row: any): Event {
    return {
      id: row.id,
      eventType: row.event_type as EventType,
      content: row.content,
      subject: row.subject || undefined,
      timestampRef: row.timestamp_ref || undefined,
      confidence: row.confidence ?? 0.5,
      sourceFragmentIds: JSON.parse(row.source_fragment_ids_json || "[]"),
      createdAt: Number(row.created_at),
    };
  }

  /**
   * 内容哈希去重
   */
  private async getByContentHash(eventType: EventType, content: string): Promise<Event | null> {
    const table = await this.db.openTable("events");
    // 简单去重：同类型 + 前 80 字符匹配
    const prefix = content.substring(0, 80);
    const results = await table.query()
      .where(`event_type = '${eventType}' AND content LIKE '${prefix.replace(/'/g, "''")}%'`)
      .limit(1)
      .toArray();
    return results.length > 0 ? this._parseEvent(results[0]) : null;
  }
}
