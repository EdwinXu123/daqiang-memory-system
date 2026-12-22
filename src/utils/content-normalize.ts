/**
 * 内容归一化与查重比对
 *
 * 背景（2026-10-24）：L2 里堆了 70 条完全重复的记忆，根因是两条写入路径查重标准不一致：
 * - 做梦路径只比 content.substring(0, 100)，长内容漏判、短内容误杀
 * - 搜索晋级路径（promoteFragmentFromLayer4）完全不查重
 */

/** 归一化：去空白、标点、统一大小写。用于查重比对，不用于存储。 */
export function normalizeForCompare(text: string): string {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[\s\u3000]+/g, "")
    .replace(/[，。！？、；：""''（）()《》\[\]{}*#`\-_>|~,.!?;:'"()]/g, "");
}

/**
 * 否定词计数：子串判重必须区分「建议删除」和「不建议删除」。
 * 实测见测试用例：只差一个「不」，语义完全相反。
 */
const NEGATION_RE = /(不|没|别|勿|禁止|\b(?:avoid|never|not|no)\b|don't|do not)/gi;
function negationCount(s: string): number {
  return (s.match(NEGATION_RE) ?? []).length;
}

/**
 * 判断两条内容是否算重复。
 * - 归一化后完全相同 → 重复
 * - 一方是另一方的子串（≥15 字）→ 重复。子串意味着信息被完全包含，
 *   不管长度差多少都算重复；去重时保留内容最全的那条，就不会丢信息。
 *   15 字门槛是为了避免"好""收到"这类短句误判。
 * - 例外：两边的否定词数量不同 → 不算重复（「建议删除」vs「不建议删除」）。
 */
export function isDuplicateContent(a: string, b: string): boolean {
  const na = normalizeForCompare(a);
  const nb = normalizeForCompare(b);
  if (!na || !nb) return false;
  if (na === nb) return true;

  const [shorter, longer] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (shorter.length < 15) return false;
  if (!longer.includes(shorter)) return false;
  // 子串命中但极性不同：多出来的部分带来了否定，语义相反，不能当重复丢掉
  if (negationCount(na) !== negationCount(nb)) return false;
  return true;
}

/** 在一组已有内容里找重复项，命中返回那条已有内容的下标，否则 -1 */
export function findDuplicateIndex(content: string, existing: string[]): number {
  for (let i = 0; i < existing.length; i++) {
    if (isDuplicateContent(content, existing[i])) return i;
  }
  return -1;
}

/** 内容 token 集合：英文/数字/路径按词，中文切成二元组 */
export function contentTokens(text: string): Set<string> {
  const t = new Set<string>();
  const low = String(text ?? "").toLowerCase();
  for (const m of low.matchAll(/[a-z0-9_.\/-]{2,}/g)) t.add(m[0]);
  for (const m of low.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    if (run.length === 1) t.add(run);
    for (let i = 0; i + 1 < run.length; i++) t.add(run.slice(i, i + 2));
  }
  return t;
}

/**
 * 词汇重合度：短的一方有多大比例被长的一方覆盖（0~1）。
 * 用于给语义查重加第二道闸：向量相似 ≠ 同一件事。
 */
export function tokenOverlap(a: string, b: string): number {
  const A = contentTokens(a);
  const B = contentTokens(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / Math.min(A.size, B.size);
}

/**
 * 日期/版本冲突：两边都有日期（或版本号），且没有任何一个相同。
 *
 * 背景（2026-12-15 实测）：bge-m3 对「2026/9/27 做梦日志」和「2026/9/30 做梦日志」
 * 给出 0.953，对「越南北宁出差」和「桥头新友公司出差」给出 0.980。
 * 「不同日期/版本的同类记录」靠阈值拦不住，只能看内容里的事实性标记；
 * 只看日期和版本，不看普通数字（否则共享的「03:00」会把差异掩盖掉）。
 */
export function hasNumericConflict(a: string, b: string): boolean {
  const extractors: ((s: string) => Set<string>)[] = [
    // 日期：2026/9/27、2026-10-11、2026.9.30
    (s) => new Set((String(s ?? "").match(/\d{4}[\/\-.]\d{1,2}(?:[\/\-.]\d{1,2})?/g) ?? []).map(x => x.replace(/[\/.]/g, "-"))),
    // 版本 / 多段数字：0.2.2、43.167.210.20
    (s) => new Set(String(s ?? "").match(/\d+\.\d+(?:\.\d+)?/g) ?? []),
  ];
  for (const extract of extractors) {
    const A = extract(a);
    const B = extract(b);
    if (A.size === 0 || B.size === 0) continue;
    let common = false;
    for (const x of A) if (B.has(x)) { common = true; break; }
    if (!common) return true;
  }
  return false;
}

/**
 * a 的 token 有多大比例出现在 b 里（0~1）。
 * 非对称：containment(新, 旧) 高 = 新内容旧记忆基本都有 = 新内容没带来新信息。
 */
export function containment(a: string, b: string): number {
  const A = contentTokens(a);
  const B = contentTokens(b);
  if (A.size === 0) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / A.size;
}

/**
 * 新记忆是否已被旧记忆覆盖（写入查重专用）。
 *
 * 只在新内容「基本没带来新东西」时才判重复，否则一律保留新记忆：
 * 宁可多一条冗余，也不能把互补细节丢掉。
 * 例：旧「四个字段优先级统一改」+ 新「appId/appSecret/encryptKey/verificationToken
 * 分别改为 fs_.xxx || env」→ 新内容有独有 token，不覆盖 → 两条都留。
 *
 * min=0.8 的依据（2026-12-15 全库 89 对 ≥0.92 配对实测）：containment 最高只有 0.86，
 * 互补型配对普遍 ≤0.6。取 0.8 等于只拦「近乎逐字复述」，宁可漏杀。
 */
export function isCoveredBy(newContent: string, existingContent: string, min = 0.8): boolean {
  if (hasNumericConflict(newContent, existingContent)) return false;
  return containment(newContent, existingContent) >= min;
}
