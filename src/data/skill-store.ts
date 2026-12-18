/**
 * Skill Store - Layer 2+ 技能管理
 * 
 * 管理系统技能、工作流、可复用组件
 * 与 Memory 的区别：
 * - Memory: 用户偏好、决策、经验（内部产生）
 * - Skill: 可复用方法、流程、工具（可执行）
 */

import crypto from 'crypto';
import type { LanceDBClient } from './lancedb';
import { escapeString, parseEmbedding, parseTags } from './db-utils';

export interface Skill {
  id: string;
  name: string;                      // 技能名称
  description: string;               // 描述
  category: 'coding' | 'automation' | 'research' | 'content' | 'other';  // 分类
  content: string;                   // 完整内容（脚本/流程/模板）
  embedding: number[];               // 向量
  tags: string[];
  triggers: string[];                // 触发关键词
  isSystem: boolean;                 // 是否系统内置
  sourcePath?: string;               // 源文件路径
  createdAt: number;
  updatedAt: number;
  usageCount: number;                // 使用次数
  lastUsedAt?: number;               // 最后使用时间
}

export interface AddSkillOptions {
  name: string;
  description: string;
  category: 'coding' | 'automation' | 'research' | 'content' | 'other';
  content: string;
  embedding: number[];
  tags?: string[];
  triggers?: string[];
  isSystem?: boolean;
  sourcePath?: string;
}

export class SkillStore {
  constructor(private db: LanceDBClient) {}

  private escapeString = escapeString;

  async add(options: AddSkillOptions): Promise<string> {
    // 单条写入曾因缺 Int64 列（usageCount/lastUsedAt）直接报错，批量路径字段是全的；
    // 统一走 addBatch，保证两条路径写入的行结构一致。
    const [id] = await this.addBatch([options]);
    return id;
  }

  async addBatch(skills: AddSkillOptions[]): Promise<string[]> {
    const now = Date.now();
    const entries = skills.map(s => ({
      id: crypto.randomUUID(),
      name: s.name,
      description: s.description,
      category: s.category,
      content: s.content,
      embedding: s.embedding || new Array(1024).fill(0),
      tags: s.tags ?? [],
      triggers: s.triggers ?? [],
      isSystem: s.isSystem ?? false,
      sourcePath: s.sourcePath || null,
      createdAt: now,
      updatedAt: now,
      usageCount: BigInt(0),
      lastUsedAt: null,
    }));

    if (entries.length > 0) {
      await (await this.db.getSkillTable()).add(entries);
    }

    return entries.map(e => e.id);
  }

  async search(queryEmbedding: number[], limit: number = 10): Promise<Skill[]> {
    const table = await this.db.getSkillTable();
    const results = await (table as any).vectorSearch(queryEmbedding).limit(limit).toArray();
    return this.parseSkills(results);
  }

  async getAll(): Promise<Skill[]> {
    const table = await this.db.getSkillTable();
    const results = await (table as any).query().where('true').toArray();
    return this.parseSkills(results);
  }

  async getById(id: string): Promise<Skill | null> {
    const table = await this.db.getSkillTable();
    const safeId = this.escapeString(id);
    const results = await (table as any).query().where(`id = '${safeId}'`).toArray();
    const skills = this.parseSkills(results);
    return skills.length > 0 ? skills[0] : null;
  }

  async getByName(name: string): Promise<Skill | null> {
    const table = await this.db.getSkillTable();
    const safeName = this.escapeString(name);
    const results = await (table as any).query().where(`name = '${safeName}'`).toArray();
    const skills = this.parseSkills(results);
    return skills.length > 0 ? skills[0] : null;
  }

  async getByCategory(category: string): Promise<Skill[]> {
    const table = await this.db.getSkillTable();
    const results = await (table as any).query()
      .where(`category = '${this.escapeString(category)}'`)
      .toArray();
    return this.parseSkills(results);
  }

  async incrementUsage(id: string): Promise<void> {
    const table = await this.db.getSkillTable();
    const now = Date.now();
    // 必须用 valuesSql：values 是字面量，'usageCount + 1' 会被当成字符串、BigInt 也不被 toSQL 支持。
    // 表达式里的列名要加反引号（双引号会被当字符串字面量 → Utf8 + Int64 类型错误）。
    await (table as any).update({
      where: `id = '${this.escapeString(id)}'`,
      valuesSql: {
        usageCount: '\`usageCount\` + 1',
        lastUsedAt: String(now)
      }
    });
  }

  async delete(id: string): Promise<boolean> {
    const table = await this.db.getSkillTable();
    const safeId = this.escapeString(id);
    const existing = await table.countRows(`id = '${safeId}'`);
    if (existing === 0) return false;
    await (table as any).delete(`id = '${safeId}'`);
    return true;
  }

  private parseSkills(results: any[]): Skill[] {
    return results.map(r => ({
      id: r.id,
      name: r.name,
      description: r.description,
      category: r.category as Skill['category'],
      content: r.content,
      embedding: this.parseEmbedding(r.embedding),
      tags: this.parseTags(r.tags),
      triggers: this.parseTriggers(r.triggers),
      isSystem: r.isSystem ?? false,
      sourcePath: r.sourcePath || undefined,
      createdAt: Number(r.createdAt),
      updatedAt: Number(r.updatedAt),
      usageCount: Number(r.usageCount ?? 0),
      lastUsedAt: r.lastUsedAt ? Number(r.lastUsedAt) : undefined,
    }));
  }

  private parseEmbedding = parseEmbedding;

  /** LanceDB 返回的 tags/triggers 是 Arrow Vector 而不是普通数组，统一交给 db-utils 解析 */
  private parseTags = parseTags;
  private parseTriggers = parseTags;
}
