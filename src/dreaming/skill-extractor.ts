/**
 * 技能提炼模块 - Skill Extractor
 *
 * 职责：
 * 1. 从精选记忆中识别可复用技能/知识模式
 * 2. 自动生成 SKILL.md 格式的技能文件
 * 3. 产出到 memory-system/skills/ 目录
 *
 * 触发时机：
 * - 目前未接入任何自动流程：它是可被调用的库，不会在 DreamLoop 里自动写文件
 *   （自动生成 SKILL.md 属于有副作用的产出，需要显式调用）
 * - 手动使用：传入 LLMClient 后调用 extractFromMemories / scanAndExtract(dryRun)
 */

import { Memory } from "../data/memory";
import type { LLMClient } from "./llm";
import * as fs from "fs";
import * as path from "path";

/**
 * 把 LLM 给的技能名变成安全的目录名。
 * 名字来自模型输出，可能是 "../../xxx"、含 "/" 或空字节，直接拼路径会写出到产出目录之外。
 */
export function sanitizeSkillDirName(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/[\/\\:*?"<>|\x00-\x1f]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/^[.\-]+/, "")
    .replace(/[.\-]+$/, "")
    .slice(0, 64);
}

export interface ExtractedSkill {
  /** 技能名称 */
  name: string;
  /** 技能描述（一句话） */
  description: string;
  /** SKILL.md 完整内容 */
  skillMd: string;
  /** 来源记忆 ID 列表 */
  sourceMemoryIds: string[];
  /** 置信度 0-1 */
  confidence: number;
}

export interface SkillExtractorConfig {
  /** SKILL.md 产出目录 */
  outputDir: string;
  /** 最小评分阈值（低于此分的记忆不参与提炼） */
  minScore?: number;
  /** 单次最多提炼数量 */
  maxSkills?: number;
}

const DEFAULT_CONFIG: Required<SkillExtractorConfig> = {
  outputDir: "/Users/edwin/Project/memory-system/skills",
  minScore: 6,
  maxSkills: 10,
};

/**
 * SKILL.md 模板
 */
function buildSkillMdTemplate(
  name: string,
  description: string,
  triggeredBy: string,
  allowedTools: string[],
  workflow: string,
  notes: string
): string {
  return `---
name: ${name}
description: ${description}
allowed-tools: Bash(${allowedTools.length > 0 ? allowedTools.join(":*,") + ":*" : "*"})
---

# ${name}

## 触发条件
${triggeredBy}

## 核心工作流程
${workflow}

## 注意事项
${notes || "无特殊注意事项。"}
`;
}

/**
 * 技能提炼服务
 * 从记忆中识别可复用技能并生成 SKILL.md
 */
export class SkillExtractor {
  private config: Required<SkillExtractorConfig>;

  constructor(
    private llm: LLMClient,
    config?: SkillExtractorConfig
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 从记忆中提炼技能
   * 核心流程：筛选高评分记忆 → LLM 分析 → 生成 SKILL.md
   */
  async extractFromMemories(
    memories: Memory[],
    existingSkills?: Set<string>
  ): Promise<ExtractedSkill[]> {
    // 1. 筛选高评分记忆
    const candidateMemories = memories.filter(
      (m) => m.score >= this.config.minScore && m.content.length > 30
    );

    if (candidateMemories.length === 0) {
      console.log("[SkillExtractor] 没有符合条件的候选记忆");
      return [];
    }

    // 2. 分批处理（避免上下文过大）
    const batches = this.chunkArray(candidateMemories, 15);
    const allSkills: ExtractedSkill[] = [];
    const skillNames = existingSkills || new Set<string>();

    for (const batch of batches) {
      const batchSkills = await this.extractFromBatch(batch, skillNames);
      for (const skill of batchSkills) {
        if (!skillNames.has(skill.name)) {
          skillNames.add(skill.name);
          allSkills.push(skill);
        }
      }

      if (allSkills.length >= this.config.maxSkills) break;
    }

    // 3. 写入文件系统
    await this.writeSkills(allSkills);

    console.log(
      `[SkillExtractor] 完成提炼: ${candidateMemories.length} 条记忆 → ${allSkills.length} 个技能`
    );
    return allSkills;
  }

  /**
   * 手动提炼单个记忆（用于增量场景）
   */
  async extractSingle(memory: Memory): Promise<ExtractedSkill | null> {
    const prompt = this.buildExtractionPrompt([memory]);
    const response = await this.llm.complete(prompt, "skill_extract");
    const skill = this.parseSkillResponse(response, [memory.id]);
    return skill;
  }

  /**
   * 扫描已有记忆，批量提炼
   */
  async scanAndExtract(
    memories: Memory[],
    dryRun = false
  ): Promise<{ newSkills: ExtractedSkill[]; skipped: string[] }> {
    const existingDirs = new Set<string>();
    try {
      const dirs = fs.readdirSync(this.config.outputDir);
      for (const d of dirs) {
        const fullPath = path.join(this.config.outputDir, d);
        if (fs.statSync(fullPath).isDirectory()) {
          existingDirs.add(d);
        }
      }
    } catch {
      // 目录不存在也没关系
    }

    const newSkills = await this.extractFromMemories(memories, existingDirs);
    const skipped = memories
      .filter((m) => m.score < this.config.minScore || m.content.length <= 30)
      .map((m) => m.id);

    if (dryRun) {
      console.log(`[SkillExtractor] Dry run: ${newSkills.length} 个新技能, ${skipped.length} 条跳过`);
      return { newSkills, skipped };
    }

    return { newSkills, skipped };
  }

  // ---- 私有方法 ----

  /**
   * 构建 LLM 提取提示词
   */
  private buildExtractionPrompt(memories: Memory[]): string {
    const memoryTexts = memories
      .map((m, i) => `[${i}] (score=${m.score}) ${m.content}`)
      .join("\n\n");

    return `你是一个技能提炼专家。请从以下记忆条目中识别可复用的技能/知识模式，并生成 SKILL.md 格式的技能文件。

判断标准：
1. **可复用性**：这个知识/流程能否在未来类似场景中重复使用？
2. **明确性**：是否有清晰的触发条件、操作步骤、工具使用？
3. **独立性**：能否脱离当前对话独立存在？

只提取真正有价值的技能。以下情况不要提取：
- 单纯的事实陈述（如"大哥喜欢用 Python"）
- 一次性事件（如"昨天修了一个 bug"）
- 过于宽泛的建议（如"要多学习"）
- 评分低于 6 的记忆

如果某条记忆确实可以提炼为技能，请按以下格式输出 JSON：
{
  "skills": [
    {
      "name": "技能名称（简短英文，kebab-case）",
      "description": "一句话描述（中文）",
      "triggeredBy": "触发条件（中文，什么情况下使用这个技能）",
      "allowedTools": ["工具名1", "工具名2"],
      "workflow": "核心工作流程（中文，分步骤描述）",
      "notes": "注意事项（可选）",
      "confidence": 0.85
    }
  ]
}

如果没有可提炼的技能，返回 {"skills": []}。

记忆条目:
${memoryTexts}

JSON:`;
  }

  /**
   * 解析 LLM 返回的技能
   */
  private parseSkillResponse(
    response: string,
    sourceIds: string[]
  ): ExtractedSkill | null {
    try {
      // 尝试提取 JSON
      const jsonMatch = response.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return null;

      const parsed = JSON.parse(jsonMatch[0]);
      const skills = parsed.skills || [];

      if (skills.length === 0) return null;

      // 只取最高置信度的一个
      const best = skills.reduce((a: any, b: any) =>
        (a.confidence || 0) > (b.confidence || 0) ? a : b
      );

      const skillMd = buildSkillMdTemplate(
        best.name,
        best.description,
        best.triggeredBy,
        best.allowedTools || [],
        best.workflow || "暂无具体工作流。",
        best.notes || ""
      );

      return {
        name: best.name,
        description: best.description,
        skillMd,
        sourceMemoryIds: sourceIds,
        confidence: best.confidence || 0.5,
      };
    } catch (e) {
      console.error("[SkillExtractor] 解析技能失败:", (e as Error).message);
      return null;
    }
  }

  /**
   * 批量提炼（内部用）
   */
  private async extractFromBatch(
    memories: Memory[],
    _existingNames: Set<string>
  ): Promise<ExtractedSkill[]> {
    const prompt = this.buildExtractionPrompt(memories);
    const response = await this.llm.complete(prompt, "skill_extract_batch");

    try {
      const jsonMatch = response.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return [];

      const parsed = JSON.parse(jsonMatch[0]);
      const skills = parsed.skills || [];

      return skills
        .map((s: any) => ({
          name: s.name,
          description: s.description,
          skillMd: buildSkillMdTemplate(
            s.name,
            s.description,
            s.triggeredBy,
            s.allowedTools || [],
            s.workflow || "",
            s.notes || ""
          ),
          sourceMemoryIds: memories.map((m) => m.id),
          confidence: s.confidence || 0.5,
        }))
        .filter((s: ExtractedSkill) => s.name);
    } catch (e) {
      console.error("[SkillExtractor] 批量解析失败:", (e as Error).message);
      return [];
    }
  }

  /**
   * 写入 SKILL.md 文件
   */
  private async writeSkills(skills: ExtractedSkill[]): Promise<void> {
    if (skills.length === 0) return;

    // 确保输出目录存在
    if (!fs.existsSync(this.config.outputDir)) {
      fs.mkdirSync(this.config.outputDir, { recursive: true });
    }

    const root = path.resolve(this.config.outputDir);
    for (const skill of skills) {
      const safeName = sanitizeSkillDirName(skill.name);
      if (!safeName) {
        console.warn(`[SkillExtractor] 跳过：技能名无法转成安全目录名: ${JSON.stringify(skill.name)}`);
        continue;
      }
      const outputPath = path.join(root, safeName, "SKILL.md");
      // 双保险：解析后的路径必须仍在产出目录内
      if (!path.resolve(outputPath).startsWith(root + path.sep)) {
        console.warn(`[SkillExtractor] 跳过：路径越界 ${outputPath}`);
        continue;
      }
      fs.writeFileSync(outputPath, skill.skillMd, "utf-8");
      console.log(`[SkillExtractor] 已写入: ${outputPath}`);
    }
  }

  /**
   * 数组分块
   */
  private chunkArray<T>(arr: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < arr.length; i += size) {
      chunks.push(arr.slice(i, i + size));
    }
    return chunks;
  }
}
