/**
 * 精选记忆类型定义 - Layer 2
 */

export interface Memory {
  id: string;
  content: string;
  embedding: number[];
  score: number;
  tags: string[];
  createdAt: number;
  updatedAt: number;
  sourceFragments: string[];
  /** 最后被召回的时间（毫秒时间戳） */
  lastReferencedAt?: number;
  /** 来源 agent */
  agent?: string;
  /** 检索层标记：2=L2, 3=L3, 4=L4（仅检索时附加，非持久化字段） */
  layer?: number;
  /** 碎片来源角色：user/assistant（仅 L4 兜底检索时附加，路B 用它跳过纯 USER 碎片） */
  from?: string;
  /** 上下文类型：memory=用户记忆, resource=项目资源, skill=技能 */
  type?: 'memory' | 'resource' | 'skill';
  /** L0: 一句话摘要（用于快速判断相关性，~50 tokens） */
  abstract?: string;
  /** L1: 核心信息概览（用于初步理解，~200 tokens） */
  overview?: string;
  /**
   * 永久记忆标记：true 时 pruning / 容量治理 / TTL 都不碰它。
   * 用途：大哥明确要求长期保留的事实（身份、约束、拍板决定）。
   */
  isPermanent?: boolean;
}

export interface AddMemoryOptions {
  content: string;
  embedding: number[];
  score: number;
  tags?: string[];
  sourceFragments?: string[];
  /** 上下文类型：memory (默认), resource, skill */
  type?: 'memory' | 'resource' | 'skill';
  /** L0 摘要（可选，由 consolidate 自动生成） */
  abstract?: string;
  /** L1 概览（可选，由 consolidate 自动生成） */
  overview?: string;
  /**
   * 跳过语义查重。仅在明确要把内容写进去时使用（如 L3 归档恢复回 L2 —— 
   * 那是同一个 id 的搬移，不该被当成重复拦掉）。默认 false。
   */
  skipSemanticDedup?: boolean;
  /** 语义查重阈值（cosine），默认 0.92。实测：真重复 ≥0.927，不同事实 ≤0.773 */
  semanticDedupThreshold?: number;
  /** 永久记忆标记（默认 false）：true 时不参与降级/清理 */
  isPermanent?: boolean;
}
