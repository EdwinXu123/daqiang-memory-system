/**
 * 用户画像存储 - ProfileStore
 *
 * 集中管理用户偏好、技能、角色等画像信息。
 * 支持 stability 检测（置信度随 evidence 累积提高），
 * 支持用户手动 pinned/forgotten。
 *
 * 数据来源：
 * - DreamLoop consolidate 阶段自动提取
 * - EventExtractor 从碎片中抽取
 * - 用户手动维护（pinned/forgotten）
 */

import type { LanceDBClient } from "./lancedb";
import { isTableNotFound } from "./lancedb";
import { escapeString } from "./db-utils";

// ---- 类型定义 ----

export type FacetType = "preference" | "skill" | "role" | "personality" | "context";
export type FacetState = "active" | "provisional" | "candidate" | "dropped";
export type UserState = "auto" | "pinned" | "forgotten";

export interface ProfileFacet {
  id: string;
  facetType: FacetType;
  key: string;           // e.g., "skill/python", "preference/code-style"
  value: string;
  confidence: number;    // 0-1，提取置信度
  evidenceCount: number; // 出现次数，累积
  stability: number;     // 0-1，越高越稳定（基于 evidence_count + 时间跨度）
  state: FacetState;
  userState: UserState;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface UpsertFacetOptions {
  facetType: FacetType;
  key: string;
  value: string;
  confidence?: number;
}

// ---- 稳定性计算 ----

/**
 * 计算 facet 的稳定性分数
 * 基于 evidence_count 和时间跨度，越久越稳定的 facet 分数越高
 */
function computeStability(evidenceCount: number, ageDays: number): number {
  // 基础分：evidence_count 越多越稳定，对数缩放
  const evidenceScore = Math.min(1, Math.log2(evidenceCount + 1) / Math.log2(10));
  // 时间分：超过 30 天基本稳定
  const timeScore = Math.min(1, ageDays / 30);
  // 加权：证据更重要
  return 0.6 * evidenceScore + 0.4 * timeScore;
}

// ---- 启发式提取规则 ----

/**
 * 从 Memory 内容中启发式提取 facet 的规则
 * 第一版不用 LLM，只做模式匹配
 */
const FACET_EXTRACTION_RULES: Array<{
  type: FacetType;
  pattern: RegExp;
  keyPrefix: string;
  extractValue: (match: RegExpMatchArray) => string;
}> = [
  // 角色/身份
  {
    type: "role",
    pattern: /\bi['']m (?:based in|located in|living in) ([^\.,\n]+)/gi,
    keyPrefix: "location",
    extractValue: (m) => m[1].trim(),
  },
  {
    type: "role",
    pattern: /\bi['']m a (?:software|full-stack|backend|frontend|data|machine learning|AI)[^\.,\n]*/gi,
    keyPrefix: "profession",
    extractValue: (m) => m[0].replace(/^i['']m /, "").trim(),
  },
  {
    type: "role",
    pattern: /\bmy name is ([^\.,\n]+)/gi,
    keyPrefix: "name",
    extractValue: (m) => m[1].trim(),
  },

  // 偏好
  {
    type: "preference",
    pattern: /\bi prefer (?:to|using|code in|write in) ([^\.,\n]+)/gi,
    keyPrefix: "preference",
    extractValue: (m) => m[1].trim(),
  },
  {
    type: "preference",
    pattern: /\bi like (?:using|coding in|working with) ([^\.,\n]+)/gi,
    keyPrefix: "preference",
    extractValue: (m) => m[1].trim(),
  },
  {
    type: "preference",
    pattern: /\bmy (?:favorite|preferred) (?:language|framework|tool|editor|database) is? ([^\.,\n]+)/gi,
    keyPrefix: "preference",
    extractValue: (m) => m[1].trim(),
  },
  {
    type: "preference",
    pattern: /\bi usually (?:use|prefer|write) ([^\.,\n]+)/gi,
    keyPrefix: "habit",
    extractValue: (m) => m[1].trim(),
  },

  // 技能
  {
    type: "skill",
    pattern: /\b(I['']m good at|can do|proficient in|expert in) ([^\.,\n]+)/gi,
    keyPrefix: "skill",
    extractValue: (m) => m[2].trim(),
  },
  {
    type: "skill",
    // 分组必须包住整个 alternation：写 /\bworks with|uses? (...)/ 时只有 uses? 分支有捕获组，
    // 命中 "works with" 时 m[1] 是 undefined，extractValue 里 .trim() 直接抛 TypeError，
    // 进而让整批画像提取失败。
    pattern: /\b(?:works with|uses?) ([^\.,\n]+)/gi,
    keyPrefix: "tech-stack",
    extractValue: (m) => (m[1] ?? "").trim(),
  },
];

// ---- 主类 ----

export class ProfileStore {
  constructor(private db: LanceDBClient) {}

  /**
   * 初始化 profiles 表
   */
  async init(): Promise<void> {
   try {
     await this.db.openTable("profiles");
     console.log("[ProfileStore] profiles table already exists (opened)");
   } catch (error) {
     // 只有「表不存在」才建表；连接损坏/权限错误必须原样抛出，不能吞成「重建一张空表」
     if (!isTableNotFound(error)) throw error;
     // 表不存在，用 makeArrowTable 创建
     const conn = await this.db["conn"];
     if (!conn) throw new Error("LanceDB not connected");

     const dummyRow = {
       id: "00000000-0000-0000-0000-000000000000",
       facet_type: "x",
       key: "x",
       value: "x",
       confidence: 0.5,
       evidence_count: 1,
       stability: 0.0,
       state: "active",
       user_state: "auto",
       first_seen_at: 0,
       last_seen_at: 0,
     };

     const { makeArrowTable } = await import("@lancedb/lancedb");
     const { Schema, Field, Utf8, Float32, Int64, Bool, List } = await import("apache-arrow");

     const schema = new Schema([
       new Field("id", new Utf8(), false),
       new Field("facet_type", new Utf8(), false),
       new Field("key", new Utf8(), false),
       new Field("value", new Utf8(), false),
       new Field("confidence", new Float32(), false),
       new Field("evidence_count", new Int64(), false),
       new Field("stability", new Float32(), false),
       new Field("state", new Utf8(), false),
       new Field("user_state", new Utf8(), false),
       new Field("first_seen_at", new Int64(), false),
       new Field("last_seen_at", new Int64(), false),
     ]);

     const arrowTable = makeArrowTable([dummyRow], { schema });
     const table = await conn.createTable("profiles", arrowTable);
     await table.delete("id = '00000000-0000-0000-0000-000000000000'");
     console.log("[ProfileStore] Created profiles table with schema");
   }
  }

  /**
   * upsert 单个 facet
   * 存在则 evidence_count++，置信度更高时覆盖 value
   */
  async upsert(options: UpsertFacetOptions): Promise<void> {
    const table = await this.db.openTable("profiles");
    const now = Date.now();
    const key = `${options.facetType}/${options.key}`;
    const safeKey = escapeString(options.key);
    const safeType = escapeString(options.facetType);
    // 库里存原文，只在拼查询时转义。以前写库转义一次、查询又转义一次，
    // 含单引号的 key/value（如 o'brien）存进去就永远查不回来。

    try {
      // 检查是否已存在
      const existing = await this._getByKeyRaw(table, safeKey, safeType);

      if (existing) {
        // 更新：evidence_count++, 更新时间
        const newEvidence = existing.evidence_count + 1;
        const ageDays = (now - existing.first_seen_at) / (24 * 60 * 60 * 1000);
        const newStability = computeStability(newEvidence, ageDays);

        // 新 confidence 高于旧 confidence 时才更新 value
        const newConfidence = options.confidence ?? 0.7;
        const newValue = newConfidence > existing.confidence ? options.value : existing.value;
        const newConf = Math.max(newConfidence, existing.confidence);

        // 状态机：新 facet 写入时是 provisional，读取端却只认 active。
        // 没有这一步，画像功能整体静默失效（写进去的全是黑洞）。
        // 稳定性到阈值就晋升；曾被 prune 成 dropped 的，来了新证据就复活成 provisional。
        const nextState =
          newStability >= 0.3 ? "active" : existing.state === "dropped" ? "provisional" : existing.state;

        await (table as any).update({
          where: `facet_type = '${safeType}' AND key = '${safeKey}'`,
          values: {
            value: newValue,
            confidence: newConf,
            evidence_count: newEvidence,
            stability: parseFloat(newStability.toFixed(4)),
            state: nextState,
            last_seen_at: now,
          },
        });
        console.log(`[ProfileStore] Updated facet: ${key} (evidence=${newEvidence}, stability=${newStability.toFixed(2)})`);
      } else {
        // 插入新 facet
        await (table as any).add([{
          id: crypto.randomUUID(),
          facet_type: options.facetType,
          key: options.key,
          value: options.value,
          confidence: options.confidence ?? 0.7,
          evidence_count: 1,
          stability: 0.1,
          state: "provisional",
          user_state: "auto",
          first_seen_at: now,
          last_seen_at: now,
        }]);
        console.log(`[ProfileStore] Added new facet: ${key} = "${options.value}"`);
      }
    } catch (e: any) {
      console.error(`[ProfileStore] upsert failed for ${key}: ${e.message}`);
      throw e;
    }
  }

  /**
   * 批量 upsert
   */
  async upsertBatch(facets: UpsertFacetOptions[]): Promise<void> {
    // 逐条写无法整批回滚，但必须把失败如实上报：
    // 旧实现第 k 条失败时调用方只看到异常，不知道前 k-1 条已落库，重试会重复累加 evidence。
    const failures: string[] = [];
    for (const f of facets) {
      try {
        await this.upsert(f);
      } catch (e: any) {
        failures.push(`${f.facetType}/${f.key}: ${e.message}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(`upsertBatch: ${failures.length}/${facets.length} 条失败（其余已写入）: ${failures.slice(0, 3).join("; ")}`);
    }
  }

  /**
   * 按类型获取所有 facets
   */
  async getByType(facetType: FacetType): Promise<ProfileFacet[]> {
    const table = await this.db.openTable("profiles");
    const results = await table.query().where(`facet_type = '${escapeString(facetType)}' AND state = 'active' AND user_state != 'forgotten'`).toArray();
    return this._parseFacets(results).sort((a, b) => b.stability - a.stability);
  }

  /**
   * 获取所有 active 且 unpinned 的 facets
   */
  async getActive(): Promise<ProfileFacet[]> {
    const table = await this.db.openTable("profiles");
    const results = await table.query().where("state = 'active' AND user_state != 'forgotten'").toArray();
    return this._parseFacets(results).sort((a, b) => b.stability - a.stability);
  }

  /**
   * 获取所有 facets（包括 dropped）
   */
  async getAll(): Promise<ProfileFacet[]> {
    const table = await this.db.openTable("profiles");
    const results = await table.query().where("true").toArray();
    return this._parseFacets(results).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  /**
   * 按 key 获取单个 facet
   */
  async getByKey(key: string, facetType?: FacetType): Promise<ProfileFacet | null> {
    const table = await this.db.openTable("profiles");
    // 同一 key 可能出现在不同 facet_type 下：给了类型就精确查；
    // 没给时取最近见到的那条（而不是让数据库随便返回一行）。
    const where = facetType
      ? `key = '${escapeString(key)}' AND facet_type = '${escapeString(facetType)}'`
      : `key = '${escapeString(key)}'`;
    const results = await table.query().where(where).toArray();
    const facets = this._parseFacets(results).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    return facets.length > 0 ? facets[0] : null;
  }

  /**
   * 设置用户状态（pinned/forgotten）
   */
  async setUserState(key: string, userState: UserState, facetType?: FacetType): Promise<void> {
    const table = await this.db.openTable("profiles");
    // 带 facet_type 时只改该类型的行；不带则改该 key 的全部行（兼容旧调用）
    const where = facetType
      ? `key = '${escapeString(key)}' AND facet_type = '${escapeString(facetType)}'`
      : `key = '${escapeString(key)}'`;
    await table.update({ where, values: { user_state: userState } });
    console.log(`[ProfileStore] Set ${key}${facetType ? ` (${facetType})` : ""} user_state=${userState}`);
  }

  /**
   * 清理低于稳定性的 facets
   * 返回被清理的数量
   */
  async pruneBelowStability(threshold: number = 0.3): Promise<number> {
    const table = await this.db.openTable("profiles");

    // 找出低稳定性的 provisional/candidate facets
    // pinned 是用户明确钉住的，永远不参与自动清理
    const lowRows = await table.query()
      .where(`stability < ${threshold} AND state IN ('provisional', 'candidate') AND user_state != 'pinned'`)
      .toArray();

    const idsToRemove = lowRows.map((r: any) => r.id);

    if (idsToRemove.length > 0) {
      // 标记为 dropped（不物理删除）
      const idList = idsToRemove.map((id: string) => `'${id}'`).join(",");
      await table.update({
        where: `id IN (${idList})`,
        values: { state: "dropped" },
      });
      console.log(`[ProfileStore] Pruned ${idsToRemove.length} low-stability facets`);
    }

    return idsToRemove.length;
  }

  /**
   * 渲染用户画像为 Markdown 格式
   * 用于注入到系统提示中
   */
  renderContext(facets: ProfileFacet[]): string {
    if (facets.length === 0) return "";

    const groups: Record<string, ProfileFacet[]> = {};
    for (const f of facets) {
      if (!groups[f.facetType]) groups[f.facetType] = [];
      groups[f.facetType].push(f);
    }

    const lines: string[] = [];
    lines.push("--- User Profile ---");

    if (groups.role && groups.role.length > 0) {
      lines.push("\n### Role / Identity");
      for (const f of groups.role.slice(0, 5)) {
        lines.push(`- ${f.key}: ${f.value}`);
      }
    }

    if (groups.preference && groups.preference.length > 0) {
      lines.push("\n### Preferences");
      for (const f of groups.preference.slice(0, 10)) {
        lines.push(`- ${f.key}: ${f.value}`);
      }
    }

    if (groups.skill && groups.skill.length > 0) {
      lines.push("\n### Skills / Tech Stack");
      for (const f of groups.skill.slice(0, 10)) {
        lines.push(`- ${f.key}: ${f.value}`);
      }
    }

    if (groups.personality && groups.personality.length > 0) {
      lines.push("\n### Personality");
      for (const f of groups.personality.slice(0, 5)) {
        lines.push(`- ${f.key}: ${f.value}`);
      }
    }

    if (groups.context && groups.context.length > 0) {
      lines.push("\n### Context");
      for (const f of groups.context.slice(0, 5)) {
        lines.push(`- ${f.key}: ${f.value}`);
      }
    }

    return lines.join("\n");
  }

  /**
   * 从 Memory 内容中启发式提取 facets
   * 第一版只做正则匹配，不开 LLM
   */
  extractFacetsFromMemory(content: string): UpsertFacetOptions[] {
    const facets: UpsertFacetOptions[] = [];

    for (const rule of FACET_EXTRACTION_RULES) {
      const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
      let match: RegExpMatchArray | null;

      while ((match = regex.exec(content)) !== null) {
        const value = rule.extractValue(match);
        if (value.length < 2) continue; // 太短跳过

        facets.push({
          facetType: rule.type,
          key: `${rule.keyPrefix}/${value.substring(0, 50)}`,
          value: value.substring(0, 200),
          confidence: 0.6, // 启发式提取，置信度中等
        });
      }
    }

    return facets;
  }

  /**
   * 从多个 Memory 中提取 facets 并 upsert
   */
  async extractAndUpsertFromMemories(memories: Array<{ id: string; content: string }>): Promise<number> {
    let extracted = 0;
    for (const mem of memories) {
      const facets = this.extractFacetsFromMemory(mem.content);
      if (facets.length > 0) {
        await this.upsertBatch(facets);
        extracted += facets.length;
      }
    }
    return extracted;
  }

  // ---- 私有方法 ----

  /**
   * 解析行数据为 ProfileFacet 数组
   */
  private _parseFacets(rows: any[]): ProfileFacet[] {
    return rows.map(r => ({
      id: r.id,
      facetType: r.facet_type as FacetType,
      key: r.key,
      value: r.value,
      confidence: r.confidence ?? 0.5,
      evidenceCount: Number(r.evidence_count ?? 1),
      stability: r.stability ?? 0.0,
      state: r.state as FacetState,
      userState: r.user_state as UserState,
      firstSeenAt: Number(r.first_seen_at),
      lastSeenAt: Number(r.last_seen_at),
    }));
  }

  /**
   * 按 key + type 查询原始行（用于 upsert 时检查存在性）
   */
  private async _getByKeyRaw(table: any, key: string, facetType: string): Promise<any | null> {
    const rows = await table.query()
      .where(`key = '${key}' AND facet_type = '${facetType}'`)
      .limit(1)
      .toArray();
    if (rows.length === 0) return null;
    const r = rows[0];
    // Int64 列（evidence_count/first_seen_at/last_seen_at）LanceDB 返回 BigInt，
    // 不转 Number 会在 upsert 里 "BigInt + 1" 抛 Cannot mix BigInt and other types（2026-11-13 修）
    return {
      ...r,
      evidence_count: Number(r.evidence_count ?? 1),
      first_seen_at: Number(r.first_seen_at ?? 0),
      last_seen_at: Number(r.last_seen_at ?? 0),
    };
  }
}
