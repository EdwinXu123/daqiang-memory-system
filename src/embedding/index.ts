/**
 * 向量化服务 - Embedding Service
 * 
 * 使用 Ollama 的 nomic-embed-text 模型
 * 输出 1024 维向量
 */

export interface EmbeddingOptions {
  model?: string;           // 嵌入模型，默认 nomic-embed-text
  baseURL?: string;          // Ollama 服务地址
  dimensions?: number;       // 向量维度，默认 1024
}

const DEFAULT_OPTIONS: Required<EmbeddingOptions> = {
  model: "bge-m3-mlx-4bit",
  baseURL: "http://localhost:28789/v1",
  dimensions: 1024  // bge-m3-mlx-4bit 输出 1024 维
};

export class EmbeddingService {
  private options: Required<EmbeddingOptions>;
  private cache: Map<string, number[]> = new Map();
  private readonly CACHE_MAX_SIZE = 10000;
  private readonly CACHE_EVICTION_RATIO = 0.5;

  constructor(options: EmbeddingOptions = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  /**
   * 生成单条文本的 embedding
   */
  async embed(text: string): Promise<number[]> {
    const cacheKey = this.normalizeText(text);
    const cached = this.cacheGet(cacheKey);
    if (cached) return cached;

    const [embedding] = await this.requestEmbeddings(text);
    this.cacheSet(cacheKey, embedding);
    return embedding;
  }

  /**
   * 批量生成 embedding：一次请求发整批（服务端支持数组 input），
   * 失败的位置返回 null（不返回零向量：零向量写进库里等于这条记忆永远检索不到）
   */
  async embedBatch(texts: string[], batchSize: number = 10, delayMs: number = 500): Promise<(number[] | null)[]> {
    const results: (number[] | null)[] = new Array(texts.length).fill(null);

    // 先吃缓存，只把未命中的发出去
    const pending: number[] = [];
    texts.forEach((t, i) => {
      const hit = this.cacheGet(this.normalizeText(t));
      if (hit) results[i] = hit;
      else pending.push(i);
    });

    let failedCount = 0;
    for (let s = 0; s < pending.length; s += batchSize) {
      const idxs = pending.slice(s, s + batchSize);
      const batch = idxs.map(i => texts[i]);

      let vectors: number[][] | null = null;
      try {
        vectors = await this.requestEmbeddings(batch);
      } catch {
        // 重试一次：限流/瞬时 5xx 很常见
        await this.delay(Math.max(delayMs, 1000));
        try {
          vectors = await this.requestEmbeddings(batch);
        } catch {
          vectors = null;
        }
      }

      if (vectors) {
        idxs.forEach((i, k) => {
          results[i] = vectors![k];
          this.cacheSet(this.normalizeText(texts[i]), vectors![k]);
        });
      } else {
        // 整批失败（可能只是其中一条有毒）：退化为逐条，能救一条是一条
        for (let k = 0; k < idxs.length; k++) {
          const i = idxs[k];
          try {
            results[i] = await this.embed(texts[i]);
          } catch (e: any) {
            console.warn(`[EmbeddingService] embedBatch 失败（已重试）: ${e.message}`);
            failedCount++;
            results[i] = null;
          }
          if (k < idxs.length - 1) await this.delay(delayMs);
        }
      }

      if (s + batchSize < pending.length) await this.delay(delayMs);
    }

    if (failedCount > 0) {
      console.warn(`[EmbeddingService] embedBatch 完成: ${texts.length} 条中 ${failedCount} 条失败`);
    }

    return results;
  }

  /**
   * 调 /embeddings 接口（单条或整批），返回按输入顺序排列并校验过的向量。
   * OpenAI 兼容接口的 data[].index 不保证顺序，按 index 重排。
   */
  private async requestEmbeddings(input: string | string[]): Promise<number[][]> {
    const expected = Array.isArray(input) ? input.length : 1;
    const response = await fetch(`${this.options.baseURL}/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer dummy" },
      body: JSON.stringify({ model: this.options.model, input }),
      // 没有超时的话，服务卡住时请求永不返回，整个检索/做梦无限挂起，接不住的只有永不 settle 的 Promise
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      throw new Error(`Embedding API error: ${response.status}`);
    }

    const data = await response.json() as { data?: Array<{ embedding?: number[]; index?: number }> };
    const items = data?.data;
    if (!Array.isArray(items) || items.length !== expected) {
      throw new Error(`Embedding API error: unexpected response format (got ${items?.length ?? 0}, expected ${expected})`);
    }

    const ordered = [...items].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return ordered.map(item => {
      const embedding = item.embedding;
      if (!embedding || !Array.isArray(embedding)) {
        throw new Error(`Embedding API error: unexpected response format`);
      }
      // 维度与数值校验：服务端换了模型（如 768 维）时直接报错，
      // 不然混合维度的向量会静默入库，之后检索要么全 0 要么抛错，表现成「怎么都搜不到」
      if (embedding.length !== this.options.dimensions) {
        throw new Error(`Embedding API error: dimension mismatch (got ${embedding.length}, expected ${this.options.dimensions})`);
      }
      if (!embedding.every((v) => Number.isFinite(v))) {
        throw new Error(`Embedding API error: non-finite values in embedding`);
      }
      return embedding;
    });
  }

  /** 读缓存并移到末尾（MRU），实现真正的 LRU 淘汰 */
  private cacheGet(key: string): number[] | undefined {
    if (!this.cache.has(key)) return undefined;
    const val = this.cache.get(key)!;
    this.cache.delete(key);
    this.cache.set(key, val);
    return val;
  }

  private cacheSet(key: string, embedding: number[]): void {
    this.cache.delete(key);
    // 真正的 LRU 淘汰：Map 按插入顺序排列，删除最旧的（头部）
    while (this.cache.size >= this.CACHE_MAX_SIZE) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) this.cache.delete(firstKey);
      else break;
    }
    this.cache.set(key, embedding);
  }

  /**
   * 计算余弦相似度
   */
  cosineSimilarity(a: number[], b: number[]): number {
    if (a.length !== b.length) {
      throw new Error("Vectors must have the same dimension");
    }

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }

    normA = Math.sqrt(normA);
    normB = Math.sqrt(normB);

    if (normA === 0 || normB === 0) return 0;
    return dotProduct / (normA * normB);
  }

  /**
   * 检查服务是否可用
   */
  async healthCheck(): Promise<boolean> {
    try {
      const response = await fetch(`${this.options.baseURL}/models`, { method: "GET" });
      return response.ok;
    } catch {
      return false;
    }
  }

  getDimensions(): number {
    return this.options.dimensions;
  }

  getModel(): string {
    return this.options.model;
  }

  clearCache(): void {
    this.cache.clear();
  }

  private normalizeText(text: string): string {
    // Unicode NFC 正规化 + 去除首尾空格，防止同义字符不同形态的问题
    return text.normalize("NFC").trim();
  }

  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

export function createEmbeddingService(options?: EmbeddingOptions): EmbeddingService {
  return new EmbeddingService(options);
}

/**
 * 计算余弦相似度（独立函数，供其他模块使用）
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    return 0;
  }

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  normA = Math.sqrt(normA);
  normB = Math.sqrt(normB);

  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (normA * normB);
}
