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
  /** 只去掉口语废话后的查询，不含同义词展开：给 embedding 用 */
  semantic: string;
  keywords: string[];
  strategies: string[];
}

// 口语化模式：命中即替换（不是取捕获组）
// 之前的写法假设 match[1] 是「剩下的查询」，但部分正则的第 1 组是指代词本身
// （那个|这个|什么的），会把「查一下那个 OpenClaw 配置」改写成「那个」。
const ORAL_PATTERNS: Array<{ regex: RegExp; name: string; replace: string }> = [
  { regex: /^查一下\s*/i, name: "remove_查一下", replace: "" },
  { regex: /^帮我找\s*/i, name: "remove_帮我找", replace: "" },
  { regex: /^帮我查\s*/i, name: "remove_帮我查", replace: "" },
  { regex: /^搜索(?:一下)?(?:关于)?\s*/i, name: "remove_搜索", replace: "" },
  { regex: /(那个|这个|什么的)/gi, name: "remove_口语指代", replace: "" },
  { regex: /之前(?:说过|提到|聊过)?\s*/g, name: "remove_之前", replace: "" },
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
      // 用空格替换而不是空串：「我之前那个 Hugo 课程网站」直接删会粘成「我Hugo」，
      // 多出来的粘连词会作为整体进入 bigram 分词，等于造了一个不存在的词。
      const next = result.replace(p.regex, " ").replace(/\s+/g, " ").trim();
      if (next !== result) {
        result = next;
        strategies.push(p.name);
      }
    }
    // 全被当作口语去掉时，退回原查询，避免拿空串去检索
    if (!result) {
      result = query.trim();
    }

    // 同义词展开前先留一份干净查询：|config|settings 这类 OR 串对 BM25 有用，
    // 但塞进 embedding 会把语义拉偏（实测「SSH 服务|service|daemon|server」）。
    const semantic = result;

    // Step 2: 同义词替换
    // 长词优先 + 占位符，避免短词的展开插进长词中间：
    // 旧实现里「数据库」先被展开成「数据库|database|db|sql」，随后「库」又命中
    // 把它改成「数据数据库|library|...库|...」，查询直接失真。
    const synonymKeys = Object.keys(SYNONYMS).sort((a, b) => b.length - a.length);
    const hits = synonymKeys.filter(key => result.includes(key));
    if (hits.length > 0) {
      const slots = new Map<string, [string, string]>();
      hits.forEach((key, i) => {
        const token = `\u0000SYN${i}\u0000`;
        slots.set(token, [key, `${key}|${SYNONYMS[key].join('|')}`]);
        result = result.split(key).join(token);
      });
      for (const [token, [key, expanded]] of slots) {
        result = result.split(token).join(expanded);
        strategies.push(`synonym:${key}`);
      }
    }

    // Step 3: 提取关键词
    const keywords = this.extractKeywords(result);
    
    return {
      original: query,
      rewritten: result,
      semantic,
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
