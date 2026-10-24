/**
 * 语义 Query 改写模块
 * 
 * 把自然语言查询改写为精确关键词，提升检索命中率。
 * 
 * 处理流程：
 * 1. 去口语化 — "查一下那个..." → 去掉废话
 * 2. 同义词替换 — "翻车" → "配置错误", "崩了" → "崩溃"
 * 3. 关键词提取 — 保留核心名词和动词
 */

export interface RewrittenQuery {
  original: string;
  rewritten: string;
  keywords: string[];
  strategies: string[];
}

// 口语化模式：匹配到就去除
const ORAL_PATTERNS: Array<{ regex: RegExp; name: string }> = [
  { regex: /^查一下[\s\S]*?(.+)$/i, name: "remove_查一下" },
  { regex: /^帮我找[\s\S]*?(.+)$/i, name: "remove_帮我找" },
  { regex: /^帮我查[\s\S]*?(.+)$/i, name: "remove_帮我查" },
  { regex: /^搜索.*?关于(.+)$/i, name: "remove_搜索关于" },
  { regex: /^.*?(那个|这个|什么的)[\s\S]*?(.+)$/i, name: "remove_口语指代" },
  { regex: /^.*?之前(说过|提到|聊过)?(.+)$/i, name: "remove_之前" },
];

// 同义词映射
const SYNONYMS: Record<string, string[]> = {
  // 通用
  "翻车": ["配置错误", "部署失败", "故障", "出问题了"],
  "崩了": ["崩溃", "报错", "异常退出"],
  "报错": ["error", "exception", "bug"],
  "搞不定": ["解决不了", "failed", "troubleshoot"],
  "搞定": ["解决", "完成", "fixed"],
  
  // 技术术语
  "重启": ["restart", "reload"],
  "安装": ["install", "setup"],
  "配置": ["config", "configuration", "settings"],
  "权限": ["permission", "access_control", "auth"],
  "内存": ["memory", "ram", "heap"],
  "磁盘": ["disk", "storage", "volume"],
  "网络": ["network", "net", "connection"],
  "进程": ["process", "pid", "task"],
  "服务": ["service", "daemon", "server"],
  "容器": ["container", "docker", "pod"],
  "镜像": ["image", "docker_image"],
  "日志": ["log", "logs", "journal"],
  "密钥": ["secret", "api_key", "token"],
  "令牌": ["token", "jwt", "bearer"],
  "数据库": ["database", "db", "sql"],
  "缓存": ["cache", "redis", "memcached"],
  
  // 中文近义词
  "框架": ["framework", "lib", "library"],
  "库": ["library", "package", "module"],
  "中间件": ["middleware", "proxy"],
  "网关": ["gateway", "api_gateway", "ingress"],
  "集群": ["cluster", "k8s", "kubernetes"],
  "流水线": ["pipeline", "ci_cd", "workflow"],
  "部署": ["deploy", "release", "push"],
  "回滚": ["rollback", "revert"],
};

// 停用词（检索时过滤掉）
const STOP_WORDS = new Set([
  "的", "了", "在", "是", "我", "有", "和", "就",
  "不", "人", "都", "一", "一个", "上", "也", "很",
  "到", "说", "要", "去", "你", "会", "着", "没有",
  "看", "好", "自己", "这", "那", "什么", "怎么", "哪个",
  "一下", "那个", "这个", "帮我", "查一下", "搜索", "找",
  "之前", "后来", "然后", "所以", "但是", "如果",
]);

export class QueryRewriter {
  /**
   * 改写查询
   */
  rewrite(query: string): RewrittenQuery {
    let result = query.trim();
    const strategies: string[] = [];

    // Step 1: 去口语化
    for (const p of ORAL_PATTERNS) {
      const match = result.match(p.regex);
      if (match && match[1]) {
        result = match[1].trim();
        strategies.push(p.name);
      }
    }

    // Step 2: 同义词替换
    const synonymKeys = Object.keys(SYNONYMS);
    for (const key of synonymKeys) {
      if (result.includes(key)) {
        result = result.replace(new RegExp(key, 'g'), `${key}|${SYNONYMS[key].join('|')}`);
        strategies.push(`synonym:${key}`);
      }
    }

    // Step 3: 提取关键词
    const keywords = this.extractKeywords(result);
    
    return {
      original: query,
      rewritten: result,
      keywords,
      strategies,
    };
  }

  /**
   * 从改写后的查询中提取关键词
   */
  private extractKeywords(text: string): string[] {
    // 按空格、竖线（OR）、标点分割
    const tokens = text.split(/[\s|，。！？、；：""''()（）]+/).filter(t => t.length > 0);
    // 过滤停用词
    return tokens.filter(t => !STOP_WORDS.has(t) && t.length >= 2);
  }

  /**
   * 将改写后的查询转为检索 filter 字符串
   * 例："OpenClaw|openclaw 翻车|配置错误" → 用于 BM25 搜索
   */
  toSearchFilter(rewritten: RewrittenQuery): string {
    // 合并所有关键词，用空格分隔（BM25 默认 AND/OR 由向量权重决定）
    return rewritten.keywords.join(' ');
  }
}
