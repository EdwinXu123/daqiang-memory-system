/**
 * Session Summary - 会话摘要
 *
 * 职责：
 * 1. 在 session 结束时自动生成 AI 摘要
 * 2. 存储到 LanceDB session_summaries 表
 * 3. 带 embedding 支持向量检索
 */

import type { LanceDBClient } from "./lancedb";
import type { EmbeddingService } from "../embedding";
import { cosineSimilarity } from "../embedding";

export interface SessionSummary {
  id: string;
  content: string;        // 摘要文本
  sessionId: string;      // 关联的 session
  messageCount: number;   // 原始消息数
  durationSecs: number;   // 对话时长
  startAt: number;
  endAt: number;
  topics: string[];       // AI 识别的话题标签
  isImportant: boolean;
  createdAt: number;
}

export interface AddSessionSummaryOptions {
  content: string;
  sessionId: string;
  messageCount: number;
  durationSecs: number;
  startAt: number;
  endAt: number;
  topics: string[];
  isImportant: boolean;
}

export class SessionSummaryStore {
  constructor(private db: LanceDBClient) {}

  /**
   * 添加一条会话摘要
   */
  async add(options: AddSessionSummaryOptions, embedding?: number[]): Promise<string> {
    const id = crypto.randomUUID();
    const summary: SessionSummary = {
      id,
      content: options.content,
      sessionId: options.sessionId,
      messageCount: options.messageCount,
      durationSecs: options.durationSecs,
      startAt: options.startAt,
      endAt: options.endAt,
      topics: options.topics,
      isImportant: options.isImportant,
      createdAt: Date.now(),
    };

    try {
      const table = await this.db.getSessionSummariesTable();
      const emb = embedding || new Array(1024).fill(0);

      await (table as any).add([{
        id: summary.id,
        content: summary.content,
        embedding: emb,
        sessionId: summary.sessionId,
        messageCount: BigInt(summary.messageCount),
        durationSecs: BigInt(summary.durationSecs),
        startAt: BigInt(summary.startAt),
        endAt: BigInt(summary.endAt),
        topics: summary.topics,
        isImportant: summary.isImportant,
        createdAt: BigInt(summary.createdAt),
      }]);
    } catch (error) {
      console.error("[SessionSummaryStore] add failed:", error);
    }

    return id;
  }

  /**
   * 批量添加
   */
  async addBatch(items: Array<{
    options: AddSessionSummaryOptions;
    embedding?: number[];
  }>): Promise<void> {
    if (items.length === 0) return;

    const table = await this.db.getSessionSummariesTable();
    const entries = items.map(item => {
      const { options, embedding } = item;
      const id = crypto.randomUUID();
      return {
        id,
        content: options.content,
        embedding: embedding || new Array(1024).fill(0),
        sessionId: options.sessionId,
        messageCount: BigInt(options.messageCount),
        durationSecs: BigInt(options.durationSecs),
        startAt: BigInt(options.startAt),
        endAt: BigInt(options.endAt),
        topics: options.topics,
        isImportant: options.isImportant,
        createdAt: BigInt(Date.now()),
      };
    });

    try {
      await (table as any).add(entries);
    } catch (error) {
      console.error("[SessionSummaryStore] addBatch failed:", error);
    }
  }

  /**
   * 获取指定 session 的摘要
   */
  async getBySession(sessionId: string): Promise<SessionSummary[]> {
    try {
      const table = await this.db.getSessionSummariesTable();
      const safeId = this.escapeString(sessionId);
      const results = await (table as any).query().where(`sessionId = '${safeId}'`).toArray();
      return results.map((r: any) => this.rowToSummary(r));
    } catch {
      return [];
    }
  }

  /**
   * 搜索摘要（最近 N 条）
   */
  async searchRecent(limit: number = 20): Promise<SessionSummary[]> {
    try {
      const table = await this.db.getSessionSummariesTable();
      const results = await (table as any).query()
        .orderBy([[new (class {} as any)(), "DESC"]])
        .limit(limit)
        .toArray();
      return results.map((r: any) => this.rowToSummary(r));
    } catch {
      return [];
    }
  }

  /**
   * 删除 session 的所有摘要
   */
  async deleteBySession(sessionId: string): Promise<number> {
    try {
      const table = await this.db.getSessionSummariesTable();
      const safeId = this.escapeString(sessionId);
      const count = await (table as any).delete(`sessionId = '${safeId}'`);
      return count;
    } catch {
      return 0;
    }
  }

  /**
   * 获取统计信息
   */
  async getStats(): Promise<{ totalCount: number }> {
    try {
      const table = await this.db.getSessionSummariesTable();
      const results = await (table as any).query().where("1=1").toArray();
      return { totalCount: results.length };
    } catch {
      return { totalCount: 0 };
    }
  }

  private escapeString(str: string): string {
    return str.replace(/'/g, "''");
  }

  private rowToSummary(row: any): SessionSummary {
    return {
      id: row.id,
      content: row.content,
      sessionId: row.sessionId,
      messageCount: Number(row.messageCount),
      durationSecs: Number(row.durationSecs),
      startAt: Number(row.startAt),
      endAt: Number(row.endAt),
      topics: row.topics || [],
      isImportant: row.isImportant === true,
      createdAt: Number(row.createdAt),
    };
  }
}
