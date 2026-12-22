/**
 * 事件存储 - EventStore
 *
 * 持久化从对话中提取的事件，支持按类型/时间段查询。
 * 用于回答"我之前做的所有决定"、"我承诺过什么"等问题。
 *
 * 数据来源：EventExtractor 从碎片中自动提取
 */

import type { LanceDBClient } from "./lancedb";
import { isTableNotFound } from "./lancedb";
import { escapeString } from "./db-utils";
import { EVENT_PATTERNS, type EventType } from "./event-patterns";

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
    } catch (error) {
      // 只有「表不存在」才建表；连接损坏/权限错误必须原样抛出，不能吞成「重建一张空表」
      if (!isTableNotFound(error)) throw error;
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

      // 创建 FTS 全文搜索索引
      try {
        const { Index } = await import("@lancedb/lancedb");
        await table.createIndex("content", { config: Index.fts({}) });
        console.log("[EventStore] FTS index created on events.content");
      } catch (e) {
        console.warn(`[EventStore] FTS index creation skipped: ${(e as Error).message}`);
      }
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
    const results = await table.query().where(`id = '${escapeString(id)}'`).limit(1).toArray();
    return results.length > 0 ? this._parseEvent(results[0]) : null;
  }

  /**
   * 按类型获取所有事件
   */
  async getByType(eventType: EventType): Promise<Event[]> {
    const table = await this.db.openTable("events");
    const results = await table.query()
      .where(`event_type = '${escapeString(eventType)}'`)
      .toArray();
    return results.map((r: any) => this._parseEvent(r))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * 全文搜索事件
   */
  async search(query: string, limit: number = 20): Promise<Event[]> {
    const table = await this.db.openTable("events");
    // 优先使用 FTS 搜索，降级到 LIKE
    try {
      const results = await (table as any).search(query, 'fts', ['content']).limit(limit).toArray();
      if (results.length > 0) return results.map((r: any) => this._parseEvent(r));
    } catch {
      // FTS 不可用，降级到 LIKE
    }
    const results = await table.query()
      // 该版本 LanceDB 不支持 LIKE ... ESCAPE：% 和 _ 无法在 SQL 里转义。
      // 先用宽松 LIKE 做候选预筛，再在 JS 里按字面子串精确过滤（events 表很小）。
      .where(`content LIKE '%${escapeString(query)}%'`)
      .toArray();
    return results
      .map(r => this._parseEvent(r))
      .filter(e => e.content.includes(query))
      .slice(0, limit);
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
    // 空表上带 where 的扫描会撞 LanceDB 的 "Cannot read empty range" 内部错误，先短路
    if (await table.countRows() === 0) return null;
    // 精确匹配全文去重。以前用「前 80 字符 LIKE 前缀」，两条不同事件只要开头相同
    // 就只留一条，另一条静默丢失；前缀里的 % / _ 还会变成通配符。
    const results = await table.query()
      .where(`event_type = '${escapeString(eventType)}' AND content = '${escapeString(content)}'`)
      .limit(1)
      .toArray();
    return results.length > 0 ? this._parseEvent(results[0]) : null;
  }
}
