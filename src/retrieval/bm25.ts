/**
 * BM25 检索 - 关键词检索增强
 * 
 * BM25 (Best Matching 25) 是一种经典的文本检索算法
 * 用于评估文档与查询的相关性
 * 
 * 特点：
 * - 基于词频 (TF) 和逆文档频率 (IDF)
 * - 考虑文档长度归一化
 * - 适合关键词检索场景
 * 
 * 使用场景：
 * - 关键词搜索
 * - 全文检索
 * - 与向量检索结合的混合检索
 */

export interface BM25Config {
  k1?: number;       // 词频饱和度参数，默认 1.5
  b?: number;        // 长度归一化参数，默认 0.75
  minTermLength?: number;  // 最小词长，默认 2
  maxDocuments?: number;   // 最大文档数，默认 10000，超过触发 LRU 淘汰
}

const DEFAULT_CONFIG: Required<BM25Config> = {
  k1: 1.5,
  b: 0.75,
  minTermLength: 2,
  maxDocuments: 10000
};

/**
 * 简单的分词器
 * 英文按单词（统一小写），中文切成二元组（bigram）
 * 中文不能按单字切：minTermLength 默认 2，单字会被全部过滤掉，
 * 结果是中文文档索引为空、中文查询直接返回空结果。
 */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  let currentWord = "";
  let cjkRun = "";

  const flushWord = () => {
    if (currentWord.length >= 2) tokens.push(currentWord.toLowerCase());
    currentWord = "";
  };
  const flushCjk = () => {
    if (!cjkRun) return;
    if (cjkRun.length === 1) {
      tokens.push(cjkRun);
    } else {
      for (let i = 0; i + 1 < cjkRun.length; i++) tokens.push(cjkRun.slice(i, i + 2));
    }
    cjkRun = "";
  };

  for (const char of text) {
    if (/[\u4e00-\u9fa5]/.test(char)) {
      flushWord();
      cjkRun += char;
    } else if (/[a-zA-Z0-9]/.test(char)) {
      flushCjk();
      currentWord += char;
    } else {
      flushWord();
      flushCjk();
    }
  }

  flushWord();
  flushCjk();

  return tokens;
}

/**
 * 文档索引
 */
interface DocumentIndex {
  id: string;
  content: string;
  tokens: string[];           // 分词结果
  tokenFreq: Map<string, number>;  // 词频统计
  length: number;             // 文档长度（词数）
}

/**
 * BM25 检索器
 */
export class BM25Retriever {
  private config: Required<BM25Config>;
  private documents: Map<string, DocumentIndex> = new Map();
  private idfCache: Map<string, number> = new Map();
  private dirty: boolean = false;  // IDF 缓存是否失效
  private insertionOrder: string[] = [];  // 记录插入顺序，用于 LRU 淘汰

  constructor(config: BM25Config = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 添加文档
   */
  addDocument(id: string, content: string): void {
    // 如果文档已存在，先真正移除旧文档和它的插入顺序记录。
    // 只 splice 不 delete 的话，下面的容量淘汰会把另一条无关文档挤掉。
    if (this.documents.has(id)) {
      this.documents.delete(id);
      const existingIdx = this.insertionOrder.indexOf(id);
      if (existingIdx !== -1) {
        this.insertionOrder.splice(existingIdx, 1);
      }
    }

    // 检查是否超过最大文档数限制
    if (this.documents.size >= this.config.maxDocuments) {
      // LRU 淘汰：移除最旧的文档
      const oldestId = this.insertionOrder.shift();
      if (oldestId) {
        this.documents.delete(oldestId);
        this.dirty = true;
        console.warn(`[BM25] 文档数超限(${this.config.maxDocuments})，LRU 淘汰: ${oldestId}`);
      }
    }

    const tokens = tokenize(content).filter(t => t.length >= this.config.minTermLength);

    // 统计词频
    const tokenFreq = new Map<string, number>();
    for (const token of tokens) {
      tokenFreq.set(token, (tokenFreq.get(token) || 0) + 1);
    }

    const doc: DocumentIndex = {
      id,
      content,
      tokens,
      tokenFreq,
      length: tokens.length
    };

    this.documents.set(id, doc);
    this.insertionOrder.push(id);
    this.dirty = true;  // 标记需要重新计算 IDF
  }

  /**
   * 删除文档
   */
  removeDocument(id: string): boolean {
    const deleted = this.documents.delete(id);
    if (deleted) {
      // 插入顺序也要同步移除，否则淘汰时会 shift 到已删除的 id，误删活文档
      const idx = this.insertionOrder.indexOf(id);
      if (idx !== -1) this.insertionOrder.splice(idx, 1);
      this.dirty = true;
    }
    return deleted;
  }

  /**
   * 更新文档
   */
  updateDocument(id: string, content: string): void {
    this.removeDocument(id);
    this.addDocument(id, content);
  }

  /**
   * 计算 IDF
   */
  private calculateIDF(term: string): number {
    // 如果缓存失效，先重建索引
    if (this.dirty) {
      this.rebuildInvertedIndex();
      this.dirty = false;
    }

    // 如果缓存有效，直接返回
    if (this.idfCache.has(term)) {
      return this.idfCache.get(term)!;
    }

    // 计算包含该词的文档数
    let docCount = 0;
    for (const doc of this.documents.values()) {
      if (doc.tokenFreq.has(term)) {
        docCount++;
      }
    }

    // IDF 公式：log((N - n + 0.5) / (n + 0.5))
    const N = this.documents.size;
    const idf = Math.log((N - docCount + 0.5) / (docCount + 0.5) + 1);

    // 更新缓存
    this.idfCache.set(term, idf);

    return idf;
  }

  /**
   * 重建倒排索引（dirty时调用，重置后重置dirty标记）
   */
  private rebuildInvertedIndex(): void {
    // 一次遍历统计 df（O(总 token 数)）。以前每个词都再扫一遍全部文档，O(词数×文档数)。
    this.idfCache.clear();
    const docCounts = new Map<string, number>();
    for (const doc of this.documents.values()) {
      for (const token of doc.tokenFreq.keys()) {
        docCounts.set(token, (docCounts.get(token) ?? 0) + 1);
      }
    }
    const N = this.documents.size;
    for (const [token, docCount] of docCounts) {
      this.idfCache.set(token, Math.log((N - docCount + 0.5) / (docCount + 0.5) + 1));
    }
  }

  /**
   * 计算 BM25 分数
   */
  private calculateBM25(doc: DocumentIndex, queryTokens: string[], avgDocLength: number = this.getAverageDocLength()): number {
    let score = 0;

    for (const token of queryTokens) {
      const idf = this.calculateIDF(token);
      const tf = doc.tokenFreq.get(token) || 0;

      if (tf === 0) continue;

      // BM25 公式
      const k1 = this.config.k1;
      const b = this.config.b;

      // 长度归一化（avgDocLength 由调用方算一次传入，避免每篇文档都遍历全库）
      const docLengthNorm = 1 - b + b * (doc.length / avgDocLength);

      // 词频归一化
      const tfNorm = tf * (k1 + 1) / (tf + k1 * docLengthNorm);

      score += idf * tfNorm;
    }

    return score;
  }

  /**
   * 获取平均文档长度
   */
  private getAverageDocLength(): number {
    if (this.documents.size === 0) return 1;

    let total = 0;
    for (const doc of this.documents.values()) {
      total += doc.length;
    }

    // 全为空 token 的文档集 total=0：不兜底会让长度归一化变成 0/0=NaN，分数全 NaN，静默返回空结果
    return total / this.documents.size || 1;
  }

  /**
   * 检索
   */
  search(query: string, topK: number = 10): Array<{ id: string; score: number; content: string }> {
    const queryTokens = tokenize(query).filter(t => t.length >= this.config.minTermLength);

    if (queryTokens.length === 0) {
      return [];
    }

    // 计算所有文档的分数（平均长度只算一次）
    const scores: Array<{ id: string; score: number; content: string }> = [];
    const avgDocLength = this.getAverageDocLength();

    for (const doc of this.documents.values()) {
      const score = this.calculateBM25(doc, queryTokens, avgDocLength);
      
      if (score > 0) {
        scores.push({
          id: doc.id,
          score,
          content: doc.content
        });
      }
    }

    // 按分数排序
    scores.sort((a, b) => b.score - a.score);

    // 返回 topK
    return scores.slice(0, topK);
  }

  /**
   * 批量检索
   */
  searchBatch(queries: string[], topK: number = 10): Array<{
    query: string;
    results: Array<{ id: string; score: number; content: string }>
  }> {
    return queries.map(query => ({
      query,
      results: this.search(query, topK)
    }));
  }

  /**
   * 获取所有文档
   */
  getAllDocuments(): Array<{ id: string; content: string }> {
    return Array.from(this.documents.values()).map(doc => ({
      id: doc.id,
      content: doc.content
    }));
  }

  /**
   * 获取文档数量
   */
  getDocumentCount(): number {
    return this.documents.size;
  }

  /**
   * 清空所有文档
   */
  clear(): void {
    this.documents.clear();
    this.insertionOrder = [];
    this.idfCache.clear();
    this.dirty = false;
  }

  /**
   * 获取索引统计
   */
  getStats(): {
    documentCount: number;
    totalTokens: number;
    uniqueTokens: number;
    avgDocLength: number;
  } {
    const docs = Array.from(this.documents.values());
    const totalTokens = docs.reduce((sum, doc) => sum + doc.tokens.length, 0);
    const uniqueTokens = new Set(docs.flatMap(doc => doc.tokens)).size;
    const avgDocLength = this.getAverageDocLength();

    return {
      documentCount: docs.length,
      totalTokens,
      uniqueTokens,
      avgDocLength
    };
  }
}

/**
 * 创建 BM25 检索器
 */
export function createBM25Retriever(config?: BM25Config): BM25Retriever {
  return new BM25Retriever(config);
}
