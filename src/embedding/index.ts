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
  baseURL: "http://localhost:8000/v1",
  dimensions: 1024  // bge-m3-mlx-4bit 输出 1024 维
};

export class EmbeddingService {
  private options: Required<EmbeddingOptions>;
  private cache: Map<string, number[]> = new Map();

  constructor(options: EmbeddingOptions = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  /**
   * 生成单条文本的 embedding
   */
  async embed(text: string): Promise<number[]> {
    // 修复：用原文直接做缓存key + NFC正规化防Unicode坑
    const cacheKey = this.normalizeText(text);
    if (this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey)!;
    }

    const response = await fetch(`${this.options.baseURL}/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer dummy" },
      body: JSON.stringify({ model: this.options.model, input: text })
    });

    if (!response.ok) {
      throw new Error(`Embedding API error: ${response.status}`);
    }

    const data = await response.json() as { data?: Array<{embedding?: number[]}> };
    const embedding = data?.data?.[0]?.embedding;
    if (!embedding || !Array.isArray(embedding)) {
      throw new Error(`Embedding API error: unexpected response format`);
    }
    
    // 缓存超过10000条时清空一半（LRU-like策略）
    if (this.cache.size > 10000) {
      const keys = Array.from(this.cache.keys()).slice(0, 5000);
      keys.forEach(k => this.cache.delete(k));
    }
    this.cache.set(cacheKey, embedding);

    return embedding;
  }

  /**
   * 批量生成 embedding
   */
  async embedBatch(texts: string[], batchSize: number = 10, delayMs: number = 500): Promise<number[][]> {
    const results: number[][] = [];

    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      // 每批内串行处理，每条之间间隔 delayMs（避免 Ollama 429/500）
      for (const text of batch) {
        try {
          const embedding = await this.embed(text);
          results.push(embedding);
        } catch {
          results.push(new Array(this.options.dimensions).fill(0));
        }
        if (batch.indexOf(text) < batch.length - 1) {
          await this.delay(delayMs);
        }
      }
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
      const response = await fetch(`${this.options.baseURL}/api/tags`, { method: "GET" });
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
