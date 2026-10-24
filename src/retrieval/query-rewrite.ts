/**
 * 语义 Query 改写模块
 *
 * 职责：
 * 1. 记忆检索前自动改写用户查询，提高召回率
 * 2. 补全缩写、扩展同义词、转换口语为专业表述
 * 3. 支持基于历史对话上下文的改写
 *
 * 使用场景：
 * - 用户在混合检索前调用，返回改写后的查询
 * - 同时返回多个角度的改写版本，扩大检索范围
 */

import type { LLMClient } from "../dreaming/llm";

export interface RewriteResult {
  /** 原始查询 */
  original: string;
  /** 改写后的查询列表（按相关性排序） */
  variants: QueryVariant[];
  /** 改写策略说明 */
  strategy: string;
}

export interface QueryVariant {
  /** 改写后的查询文本 */
  text: string;
  /** 变体类型 */
  type: "expansion" | "专业化" | "同义词" | "补全" | "角度转换";
  /** 权重 0-1（越高越优先） */
  weight: number;
  /** 为什么这样改写（便于调试） */
  reason?: string;
}

export interface QueryRewriterConfig {
  /** 最大返回变体数 */
  maxVariants?: number;
  /** 是否使用 LLM 改写（false 则用规则模式） */
  useLLM?: boolean;
  /** 历史对话上下文（最近 N 条，用于补全代词） */
  contextWindow?: number;
}

const DEFAULT_CONFIG: Required<QueryRewriterConfig> = {
  maxVariants: 5,
  useLLM: true,
  contextWindow: 3,
};

/**
 * 内置规则映射表（无需 LLM 的快速改写）
 */
const RULE_MAPPINGS: Record<string, { synonyms: string[]; expand: string[] }> = {
  // 缩写 → 全称
  "llm": { synonyms: ["大语言模型", "大型语言模型", "LLM"], expand: ["large language model"] },
  "ai": { synonyms: ["人工智能", "AI技术"], expand: ["artificial intelligence"] },
  "api": { synonyms: ["应用程序接口", "API接口"], expand: ["application programming interface"] },
  "web": { synonyms: ["网页", "网站", "互联网"], expand: ["website", "webpage", "internet"] },
  "mac": { synonyms: ["苹果电脑", "macOS"], expand: ["macos", "apple computer"] },
  "node": { synonyms: ["node.js", "nodejs"], expand: ["node javascript runtime"] },
  "ts": { synonyms: ["TypeScript", "ts语言"], expand: ["typescript"] },
  "pg": { synonyms: ["PostgreSQL", "postgres", "postgresql"], expand: ["postgres"] },
  "mysql": { synonyms: ["MySQL数据库"], expand: ["mysql database"] },
  "docker": { synonyms: ["Docker容器", "容器化"], expand: ["docker container", "containerization"] },
  "k8s": { synonyms: ["Kubernetes", "k8s集群"], expand: ["kubernetes cluster"] },
  "vps": { synonyms: ["虚拟机", "云服务器", "vps服务器"], expand: ["virtual private server", "cloud server"] },
  "ssh": { synonyms: ["远程连接", "ssh连接"], expand: ["secure shell", "remote connection"] },
  "git": { synonyms: ["版本控制", "git仓库"], expand: ["version control", "git repository"] },

  // 口语 → 正式
  "跑一下": { synonyms: ["运行", "执行", "调试"], expand: ["run", "execute", "debug"] },
  "写个": { synonyms: ["编写", "开发", "创建"], expand: ["write", "develop", "create"] },
  "查一下": { synonyms: ["查询", "搜索", "检索"], expand: ["search", "query", "lookup"] },
  "弄个": { synonyms: ["设置", "配置", "搭建"], expand: ["setup", "configure", "build"] },
  "挂了": { synonyms: ["崩溃", "异常退出", "服务不可用"], expand: ["crash", "unavailable", "service down"] },
  "卡了": { synonyms: ["无响应", "延迟高", "性能问题"], expand: ["unresponsive", "high latency", "performance issue"] },

  // 技术术语映射
  "embedding": { synonyms: ["向量嵌入", "词嵌入", "文本向量"], expand: ["text embedding", "vector representation"] },
  "retrieval": { synonyms: ["检索", "召回", "搜索"], expand: ["search", "recall"] },
  "向量数据库": { synonyms: ["vector database", "向量db"], expand: ["vector store", "vector db"] },
};

/**
 * 语义查询改写服务
 */
export class QueryRewriter {
  private config: Required<QueryRewriterConfig>;

  constructor(
    private llm?: LLMClient,
    config?: QueryRewriterConfig
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 改写用户查询（主入口）
   *
   * 流程：
   * 1. 规则改写（快速，无需 LLM）
   * 2. LLM 改写（如果启用）
   * 3. 合并、去重、排序
   */
  async rewrite(original: string, context?: string[]): Promise<RewriteResult> {
    if (!original || original.trim().length === 0) {
      return Promise.resolve({
        original: "",
        variants: [],
        strategy: "empty_query",
      });
    }

    const variants: QueryVariant[] = [];

    // 1. 规则改写
    const ruleVariants = this.applyRules(original);
    variants.push(...ruleVariants);

    // 2. LLM 改写
    if (this.config.useLLM && this.llm) {
      const llmVariants = await this.llmRewrite(original, context);
      const merged = [...variants, ...(llmVariants || [])];
      return this.mergeAndSort(merged);
    }

    return this.mergeAndSort(variants);
  }

  /**
   * 基于上下文的改写（用于多轮对话）
   * 处理代词、省略等
   */
  rewriteWithContext(original: string, history: string[]): Promise<RewriteResult> {
    return this.rewrite(original, history);
  }

  /**
   * 规则改写：缩写扩展、同义词、口语转换
   */
  private applyRules(query: string): QueryVariant[] {
    const variants: QueryVariant[] = [];
    const tokens = query.toLowerCase();

    // 1. 检查规则映射
    for (const [keyword, mapping] of Object.entries(RULE_MAPPINGS)) {
      if (tokens.includes(keyword)) {
        // 同义词替换
        for (const synonym of mapping.synonyms) {
          variants.push({
            text: query.replace(new RegExp(keyword, "gi"), synonym),
            type: "同义词",
            weight: 0.7,
            reason: `同义词替换: ${keyword} → ${synonym}`,
          });
        }
        // 补充英文
        for (const expand of mapping.expand) {
          if (expand !== keyword) {
            variants.push({
              text: `${query} (${expand})`,
              type: "expansion",
              weight: 0.6,
              reason: `补充英文: ${expand}`,
            });
          }
        }
      }
    }

    // 2. 去重
    return this.deduplicateVariants(variants);
  }

  /**
   * LLM 改写
   */
  private async llmRewrite(
    original: string,
    context?: string[]
  ): Promise<QueryVariant[]> {
    if (!this.llm) return [];

    const prompt = this.buildRewritePrompt(original, context);
    const response = await this.llm.complete(prompt, "query_rewrite");

    try {
      const jsonMatch = response.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return [];

      const parsed = JSON.parse(jsonMatch[0]);
      const variants = (parsed.variants || []).map((v: any) => ({
        text: v.text,
        type: (v.type as QueryVariant["type"]) || "角度转换",
        weight: v.weight || 0.5,
        reason: v.reason,
      }));

      return variants.filter((v: QueryVariant) => v.text && v.text !== original);
    } catch {
      return [];
    }
  }

  /**
   * 构建改写提示词
   */
  private buildRewritePrompt(original: string, context?: string[]): string {
    const contextHint = context
      ? `\n\n最近的对话上下文（用于补全省略）:\n${context.join("\n")}`
      : "";

    return `你是一个查询改写专家。请将用户的查询改写为多个角度的表达，以提高记忆检索的召回率。

要求：
1. **expansion**：补充专业术语、英文对照、全称
2. **专业化**：将口语转化为技术表述
3. **同义词**：使用同义/近义词替换
4. **角度转换**：从不同视角描述同一需求
5. **补全**：根据上下文补全省略的主语、宾语

返回格式（必须返回有效JSON）：
{
  "variants": [
    {
      "text": "改写后的查询",
      "type": "expansion|专业化|同义词|补全|角度转换",
      "weight": 0.85,
      "reason": "改写原因"
    }
  ]
}

用户查询: "${original}"${contextHint}

JSON:`;
  }

  /**
   * 合并、去重、排序
   */
  private async mergeAndSort(
    variants: QueryVariant[]
  ): Promise<RewriteResult> {
    // 去重（按 text 内容）
    const seen = new Set<string>();
    const unique: QueryVariant[] = [];
    for (const v of variants) {
      const key = v.text.trim().toLowerCase();
      if (!seen.has(key) && v.text !== "") {
        seen.add(key);
        unique.push(v);
      }
    }

    // 排序：按 weight 降序
    unique.sort((a, b) => b.weight - a.weight);

    return {
      original: variants.length > 0 ? variants[0].text || "" : "",
      variants: unique.slice(0, this.config.maxVariants),
      strategy: unique.length > 0 ? unique.map((v) => v.type).join(", ") : "none",
    };
  }

  /**
   * 变体去重（基于规则）
   */
  private deduplicateVariants(variants: QueryVariant[]): QueryVariant[] {
    const seen = new Set<string>();
    return variants.filter((v) => {
      const key = v.text.trim().toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * 快速改写（纯规则模式，不依赖 LLM）
   */
  rewriteRuleOnly(original: string): RewriteResult {
    const variants = this.applyRules(original);
    const sorted = [...variants].sort((a, b) => b.weight - a.weight);
    return {
      original,
      variants: sorted.slice(0, this.config.maxVariants),
      strategy: "rule-only",
    };
  }
}
