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
import { escapeString, parseEmbedding } from './db-utils';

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
    const id = crypto.randomUUID();
    const now = Date.now();

    const skill: Skill = {
      id,
      name: options.name,
      description: options.description,
      category: options.category,
      content: options.content,
      embedding: options.embedding || new Array(1024).fill(0),
      tags: options.tags ?? [],
      triggers: options.triggers ?? [],
      isSystem: options.isSystem ?? false,
      sourcePath: options.sourcePath,
      createdAt: now,
      updatedAt: now,
      usageCount: 0,
    };

    await (await this.db.getSkillTable()).add([skill as any]);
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
    // 必须用 valuesSql：values 是字面量，'usageCount + 1' 会被当成字符串、BigInt 也不被 toSQL 支持
    await (table as any).update({
      where: `id = '${this.escapeString(id)}'`,
      valuesSql: {
        usageCount: "usageCount + 1",
        lastUsedAt: String(now)
      }
    });
  }

  async delete(id: string): Promise<boolean> {
    const table = await this.db.getSkillTable();
    await (table as any).delete(`id = '${this.escapeString(id)}'`);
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
  
  private parseTags = (tags: any) => {
    if (!tags) return [];
    if (Array.isArray(tags)) return tags;
    try { return JSON.parse(tags); } catch { return []; }
  };

  private parseTriggers = (triggers: any) => {
    if (!triggers) return [];
    if (Array.isArray(triggers)) return triggers;
    try { return JSON.parse(triggers); } catch { return []; }
  };
}
