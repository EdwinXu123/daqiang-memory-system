/**
 * Resource Store - Layer 2+ 资源管理
 * 
 * 管理项目文档、网页、代码仓库等"外部资源"
 * 与 Memory 的区别：
 * - Memory: 用户偏好、决策、经验（内部产生）
 * - Resource: 外部参考信息（URL、文档、代码）
 */

import crypto from 'crypto';
import type { LanceDBClient } from './lancedb';
import { escapeString, parseEmbedding, parseTags } from './db-utils';

export interface Resource {
  id: string;
  title: string;                    // 标题
  url?: string;                     // 来源 URL
  content: string;                  // 完整内容
  embedding: number[];              // 向量
  score: number;                    // 重要性评分
  tags: string[];
  resourceType: 'doc' | 'url' | 'code' | 'config';  // 资源类型
  sourcePath?: string;              // 本地文件路径（如果是本地文件）
  createdAt: number;
  updatedAt: number;
  lastReferencedAt?: number;
}

export interface AddResourceOptions {
  title: string;
  url?: string;
  content: string;
  embedding: number[];
  score: number;
  tags?: string[];
  resourceType: 'doc' | 'url' | 'code' | 'config';
  sourcePath?: string;
}

export class ResourceStore {
  constructor(private db: LanceDBClient) {}

  private escapeString = escapeString;

  async add(options: AddResourceOptions): Promise<string> {
    const id = crypto.randomUUID();
    const now = Date.now();

    const resource: Resource = {
      id,
      title: options.title,
      url: options.url || undefined,
      content: options.content,
      embedding: options.embedding || new Array(1024).fill(0),
      score: options.score,
      tags: options.tags ?? [],
      resourceType: options.resourceType,
      sourcePath: options.sourcePath || undefined,
      createdAt: now,
      updatedAt: now,
    };

    // 与 addBatch 对齐：可选列统一写 null，不要让 undefined 进 Arrow 表
    await (await this.db.getResourceTable()).add([{
      ...resource,
      url: resource.url ?? null,
      sourcePath: resource.sourcePath ?? null,
    } as any]);
    return id;
  }

  async addBatch(resources: AddResourceOptions[]): Promise<string[]> {
    const now = Date.now();
    const entries = resources.map(r => ({
      id: crypto.randomUUID(),
      title: r.title,
      url: r.url || null,
      content: r.content,
      embedding: r.embedding || new Array(1024).fill(0),
      score: r.score,
      tags: r.tags ?? [],
      resourceType: r.resourceType,
      sourcePath: r.sourcePath || null,
      createdAt: now,
      updatedAt: now,
    }));

    if (entries.length > 0) {
      await (await this.db.getResourceTable()).add(entries);
    }

    return entries.map(e => e.id);
  }

  async search(queryEmbedding: number[], limit: number = 10): Promise<Resource[]> {
    const table = await this.db.getResourceTable();
    const results = await (table as any).vectorSearch(queryEmbedding).limit(limit).toArray();
    return this.parseResources(results);
  }

  async getAll(): Promise<Resource[]> {
    const table = await this.db.getResourceTable();
    const results = await (table as any).query().where('true').toArray();
    return this.parseResources(results);
  }

  async getById(id: string): Promise<Resource | null> {
    const table = await this.db.getResourceTable();
    const safeId = this.escapeString(id);
    const results = await (table as any).query().where(`id = '${safeId}'`).toArray();
    const resources = this.parseResources(results);
    return resources.length > 0 ? resources[0] : null;
  }

  async getByType(resourceType: 'doc' | 'url' | 'code' | 'config'): Promise<Resource[]> {
    const table = await this.db.getResourceTable();
    const results = await (table as any).query()
      // 列名大小写敏感，必须加反引号（双引号在这个方言里是字符串字面量）
      .where(`\`resourceType\` = '${this.escapeString(resourceType)}'`)
      .toArray();
    return this.parseResources(results);
  }

  async delete(id: string): Promise<boolean> {
    const table = await this.db.getResourceTable();
    const safeId = this.escapeString(id);
    // 先数再删：删不存在的东西也返回 true，调用方会以为清掉了
    const existing = await table.countRows(`id = '${safeId}'`);
    if (existing === 0) return false;
    await (table as any).delete(`id = '${safeId}'`);
    return true;
  }

  private parseResources(results: any[]): Resource[] {
    return results.map(r => ({
      id: r.id,
      title: r.title,
      url: r.url || undefined,
      content: r.content,
      embedding: this.parseEmbedding(r.embedding),
      score: Number(r.score),
      tags: this.parseTags(r.tags),
      resourceType: r.resourceType as 'doc' | 'url' | 'code' | 'config',
      sourcePath: r.sourcePath || undefined,
      createdAt: Number(r.createdAt),
      updatedAt: Number(r.updatedAt),
      lastReferencedAt: r.lastReferencedAt ? Number(r.lastReferencedAt) : undefined,
    }));
  }

  private parseEmbedding = parseEmbedding;

  /** LanceDB 返回的 tags 是 Arrow Vector 而不是普通数组，统一交给 db-utils 解析 */
  private parseTags = parseTags;
}
