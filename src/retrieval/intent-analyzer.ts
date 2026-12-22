/**
 * Intent Analyzer - 意图分析
 * 
 * 将用户查询分解为多个 TypedQuery，分别检索不同类型
 */

import { LLMClient } from '../dreaming/llm';

export interface TypedQuery {
  type: 'memory' | 'resource' | 'skill';
  query: string;
  confidence: number;
}

export interface IntentAnalysis {
  originalQuery: string;
  typedQueries: TypedQuery[];
  intent: string;  // 总体意图描述
}

const INTENT_ANALYSIS_PROMPT = `你是一个查询意图分析助手。请将用户的查询分解为多个 TypedQuery，每个查询针对特定类型的数据源。

## 数据类型

1. **memory** (用户记忆)
   - 用户偏好、习惯、决策
   - 历史对话中的重要信息
   - 技术选型、商业模式判断

2. **resource** (项目资源)
   - API 文档、教程、网页
   - 代码片段、配置文件
   - 项目文档、设计稿

3. **skill** (技能流程)
   - 可复用的工作流程
   - 操作指南、最佳实践
   - CLI 命令、脚本

## 输出格式

只返回 JSON，不要其他文字：
{
  "intent": "总体意图描述",
  "queries": [
    {
      "type": "memory|resource|skill",
      "query": "改写后的查询",
      "confidence": 0.9
    }
  ]
}

## 拆分原则

- 先判断：这条查询真的需要跨数据类型吗？多数查询只需要 1 条。
- 最多 3 条，宁少勿多：凑数的低置信度子查询只会缩小检索面、拖慢速度。
- confidence 低于 0.5 的不要输出。
- query 用用户提问的语言，不要翻译成英文。
- 每条 query 要是独立可检索的表述，不要只是把原句复制三遍。

## 示例

用户："大哥的 Agnes 配置"
→ {
    "intent": "查找 Agnes 相关配置",
    "queries": [
      {"type": "memory", "query": "Agnes 配置偏好", "confidence": 0.9},
      {"type": "resource", "query": "Agnes API 文档", "confidence": 0.7},
      {"type": "skill", "query": "Agnes 配置流程", "confidence": 0.6}
    ]
  }

用户："怎么部署 OpenClaw"
→ {
    "intent": "获取 OpenClaw 部署指南",
    "queries": [
      {"type": "resource", "query": "OpenClaw 部署文档", "confidence": 0.9},
      {"type": "skill", "query": "OpenClaw 部署流程", "confidence": 0.8},
      {"type": "memory", "query": "OpenClaw 部署经验", "confidence": 0.5}
    ]
  }

用户："昨天说的那个备份脚本放哪了"
→ {
    "intent": "查找备份脚本的位置",
    "queries": [
      {"type": "memory", "query": "备份脚本 路径 位置", "confidence": 0.9}
    ]
  }

## 当前查询

"{query}"

请分析意图并返回 JSON。`;

export class IntentAnalyzer {
  constructor(private llm: LLMClient) {}

  /**
   * 分析用户查询意图
   */
  async analyze(query: string): Promise<IntentAnalysis> {
    const prompt = INTENT_ANALYSIS_PROMPT.replace('{query}', query);
    
    try {
      const response = await this.llm.complete(prompt, 'intent_analysis');

      const parsed = this.parseIntentResponse(response, query);
      return parsed;
    } catch (error) {
      console.warn('[IntentAnalyzer] 分析失败，使用默认策略:', error);
      return this.fallbackAnalysis(query);
    }
  }

  /**
   * 解析 LLM 响应
   */
  private parseIntentResponse(response: string, originalQuery: string = ''): IntentAnalysis {
    try {
      // 尝试从 markdown 代码块中提取 JSON
      const jsonMatch = response.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('No JSON found');
      
      const data = JSON.parse(jsonMatch[0]) as {
        intent: string;
        queries: Array<{
          type: 'memory' | 'resource' | 'skill';
          query: string;
          confidence: number;
        }>;
      };

      return {
        originalQuery,
        intent: data.intent || 'unknown',
        typedQueries: data.queries.map(q => ({
          type: q.type,
          query: q.query,
          confidence: Math.min(1.0, Math.max(0.0, q.confidence ?? 0.5))
        }))
      };
    } catch {
      // 解析失败必须退回原查询：传空串会让下游检索空字符串，静默零结果
      return this.fallbackAnalysis(originalQuery);
    }
  }

  /**
   * 回退策略：当 LLM 调用失败时使用
   */
  private fallbackAnalysis(query: string): IntentAnalysis {
    const lowerQuery = query.toLowerCase();
    const queries: TypedQuery[] = [];

    // 简单关键词匹配
    if (lowerQuery.includes('配置') || lowerQuery.includes('偏好') || lowerQuery.includes('喜欢')) {
      queries.push({ type: 'memory', query, confidence: 0.8 });
    }
    if (lowerQuery.includes('文档') || lowerQuery.includes('api') || lowerQuery.includes('教程')) {
      queries.push({ type: 'resource', query, confidence: 0.8 });
    }
    if (lowerQuery.includes('怎么') || lowerQuery.includes('如何') || lowerQuery.includes('流程')) {
      queries.push({ type: 'skill', query, confidence: 0.8 });
    }

    // 如果没匹配到任何类型，默认搜索 memory
    if (queries.length === 0) {
      queries.push({ type: 'memory', query, confidence: 0.5 });
    }

    return {
      originalQuery: query,
      intent: 'auto-detected',
      typedQueries: queries
    };
  }
}
