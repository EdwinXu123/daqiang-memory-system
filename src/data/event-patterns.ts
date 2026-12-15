/**
 * 事件提取模式 - 共享定义
 * 
 * fact / decision / commitment / preference / question / foresight 的启发式正则
 * 被 EventStore 和 EventExtractor 共用，避免重复定义。
 */

export type EventType = "fact" | "decision" | "commitment" | "preference" | "question" | "foresight";

export const EVENT_PATTERNS: Record<EventType, RegExp[]> = {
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
