/**
 * 数据库工具函数
 * 被 MemoryStore / ArchiveStore / FragmentStore / FragmentSignalStore 共用
 */

/**
 * 转义字符串中的单引号（LanceDB SQL filter 防注入）
 */
export function escapeString(str: string): string {
  if (typeof str !== "string") return "";
  // 全英文数字无特殊字符的可以直接返回（提高性能）
  if (/^[a-zA-Z0-9_\-]+$/.test(str)) return str;
  return str.replace(/'/g, "''");
}

/**
 * 解析 embedding 字段（Arrow/FixedSizeList → number[]）
 */
export function parseEmbedding(embedding: any): number[] {
  // Arrow Vector 有 toArray() 方法
  if (typeof embedding?.toArray === 'function') {
    return embedding.toArray().map((v: any) => Number(v));
  }
  if (Array.isArray(embedding)) {
    return embedding.map((v: any) => Number(v));
  }
  if (typeof embedding === "string") {
    try {
      return JSON.parse(embedding);
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * 解析 tags 字段（Arrow List / Vector → string[]）
 */
export function parseTags(tags: any): string[] {
  if (Array.isArray(tags)) {
    // 过滤 null 和空字符串
    return tags.filter((t: any) => t !== null && t !== undefined && t !== '');
  }
  // Arrow Vector 有 toArray() 方法
  if (typeof tags?.toArray === 'function') {
    const arr = tags.toArray();
    return arr.filter((t: any) => t !== null && t !== undefined && t !== '');
  }
  if (typeof tags === "string" && tags) {
    try {
      const parsed = JSON.parse(tags);
      return Array.isArray(parsed) ? parsed.filter((t: any) => t !== null) : [];
    } catch {
      return tags.split(",").map((t: string) => t.trim()).filter((t: string) => t !== '');
    }
  }
  return [];
}

/**
 * 解析 sourceFragments 字段（Arrow List / Vector → string[]）
 */
export function parseSourceFragments(sf: any): string[] {
  if (Array.isArray(sf)) return sf;
  // Arrow Vector 有 toArray() 方法
  if (typeof sf?.toArray === 'function') {
    return sf.toArray();
  }
  if (typeof sf === "string" && sf) {
    try {
      return JSON.parse(sf);
    } catch {
      return sf.split(",").map((t: string) => t.trim());
    }
  }
  return [];
}
