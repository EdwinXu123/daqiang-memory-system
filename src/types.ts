/**
 * OpenClaw Hook 类型定义
 */

export interface HookContext {
  /** 事件名称 */
  event: string;
  
  /** 会话 ID */
  sessionId?: string;
  
  /** 消息对象 */
  message?: HookMessage;
  
  /** 时间戳 */
  timestamp: number;
  
  /** 原始事件数据 */
  raw?: unknown;
}

export interface HookMessage {
  /** 消息 ID */
  id?: string;
  
  /** 消息内容 */
  content: string;
  
  /** 发送者 */
  sender?: string;
  
  /** 来源 */
  from?: string;
  
  /** 接收者 */
  to?: string;
  
  /** 频道 */
  channel?: string;
  
  /** 时间戳 */
  timestamp?: number;
  
  /** 附件 */
  attachments?: unknown[];
}

export interface HookResult {
  /** 是否成功 */
  success: boolean;
  
  /** 执行的动作 */
  action: string;
  
  /** 原因（跳过时） */
  reason?: string;
  
  /** 错误信息 */
  error?: string;
  
  /** 附加数据 */
  data?: unknown;
}

export interface HookHandler {
  /** 处理事件 */
  handle(context: HookContext, config?: unknown): Promise<HookResult>;
  
  /** 获取配置 schema */
  getConfigSchema?(): object;
}

export interface HookConfig {
  /** Hook 名称 */
  name: string;
  
  /** 是否启用 */
  enabled: boolean;
  
  /** 监听的事件 */
  events: string[];
  
  /** 处理函数路径 */
  handler: string;
  
  /** 配置 */
  config?: Record<string, any>;
}
