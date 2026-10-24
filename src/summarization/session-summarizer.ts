/**
 * Session Summarizer - 会话摘要生成器
 *
 * 职责：在 session 结束时自动生成 AI 撰写的一段落摘要
 */

import type { OpenClawLLM } from "../dreaming/llm";

export interface SummaryResult {
  summary: string;
  topics: string[];
  isImportant: boolean;
  actionItems: string[];
}

export class SessionSummarizer {
  private maxTokens: number = 2000;

  constructor(private llm: OpenClawLLM) {}

  /**
   * 根据 session 的消息列表生成摘要
   */
  async summarize(
    messages: Array<{ role: string; text: string; timestamp?: number }>,
    sessionId: string,
    durationSecs: number,
    startAt: number
  ): Promise<SummaryResult | null> {
    if (messages.length === 0) return null;

    const keyMessages = messages.filter(m => m.role !== "tool_result");
    const truncated = this.truncateMessages(keyMessages, this.maxTokens);

    const prompt = `你是一个记忆整理助手。以下是一个 session 的关键对话消息，请生成一段 50-150 字的中文总结。

要求：
- 概括这段对话的核心话题
- 记录关键决策/结论/行动项
- 提取 3-5 个话题标签
- 如果对话是闲聊无实质内容，标记为"闲聊"标签，summary 用"日常聊天，无重要信息"

返回纯 JSON，不要有其他文字：
{
  "summary": "摘要文本",
  "topics": ["标签1", "标签2", "标签3"],
  "isImportant": true,
  "actionItems": ["行动项1"]
}

---
Session: ${sessionId}
时长: ${durationSecs} 秒
消息数: ${messages.length}

关键消息：
${truncated}`;

    try {
      const raw = await this.llm.complete(prompt, "session_summary");

      const cleaned = raw
        .replace(/```json\s*/g, "")
        .replace(/```/g, "")
        .trim();

      const parsed = JSON.parse(cleaned);
      return {
        summary: parsed.summary || "无内容",
        topics: Array.isArray(parsed.topics) ? parsed.topics : [],
        isImportant: parsed.isImportant !== false,
        actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems : [],
      };
    } catch (error) {
      console.error("[SessionSummarizer] summarize failed:", error);
      return {
        summary: messages[0].text.substring(0, 100),
        topics: ["摘要"],
        isImportant: false,
        actionItems: [],
      };
    }
  }

  private truncateMessages(
    messages: Array<{ role: string; text: string }>,
    maxTokens: number
  ): string {
    const maxChars = maxTokens * 4;
    let result = "";
    const sorted = [...messages].reverse();
    for (const msg of sorted) {
      const line = `[${msg.role}] ${msg.text}\n`;
      if (result.length + line.length > maxChars) {
        if (result.length === 0) {
          result = line.substring(0, maxChars);
        }
        break;
      }
      result += line;
    }
    return result || "无消息";
  }
}
