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

    // 命中缓存 → 移到末尾（MRU），实现真正的 LRU 淘汰
    if (this.cache.has(cacheKey)) {
      const val = this.cache.get(cacheKey)!;
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, val);
      return val;
    }

    const response = await fetch(`${this.options.baseURL}/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer dummy" },
      body: JSON.stringify({ model: this.options.model, input: text }),
      // 没有超时的话，服务卡住时请求永不返回，整个检索/做梦无限挂起，接不住的只有永不 settle 的 Promise
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      throw new Error(`Embedding API error: ${response.status}`);
    }

    const data = await response.json() as { data?: Array<{embedding?: number[]}> };
    const embedding = data?.data?.[0]?.embedding;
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

    // 真正的 LRU 淘汰：Map 按插入顺序排列，删除最旧的（头部）
    while (this.cache.size >= this.CACHE_MAX_SIZE) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) this.cache.delete(firstKey);
      else break;
    }
    this.cache.set(cacheKey, embedding);

    return embedding;
  }

  /**
   * 批量生成 embedding
   * 失败的位置返回 null（不返回零向量：零向量写进库里等于这条记忆永远检索不到）
   */
  async embedBatch(texts: string[], batchSize: number = 10, delayMs: number = 500): Promise<(number[] | null)[]> {
    const results: (number[] | null)[] = [];
    let failedCount = 0;

    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      // 每批内串行处理，每条之间间隔 delayMs（避免 Ollama 429/500）
      for (let j = 0; j < batch.length; j++) {
        const text = batch[j];
        try {
          const embedding = await this.embed(text);
          results.push(embedding);
        } catch (e: any) {
          // 重试一次：限流/瞬时 5xx 很常见
          await this.delay(Math.max(delayMs, 1000));
          try {
            results.push(await this.embed(text));
          } catch (e2: any) {
            console.warn(`[EmbeddingService] embedBatch 失败（已重试）: ${e2.message}`);
            failedCount++;
            results.push(null);
          }
        }
        // 按索引判断末条：同批有重复文本时 indexOf 永远返回第一个下标，延迟会错位
        if (j < batch.length - 1) {
          await this.delay(delayMs);
        }
      }
    }

    if (failedCount > 0) {
      console.warn(`[EmbeddingService] embedBatch 完成: ${texts.length} 条中 ${failedCount} 条失败`);
    }

    return results;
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
