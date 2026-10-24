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
 * 判断两条内容是否算重复。
 * - 归一化后完全相同 → 重复
 * - 一方是另一方的子串（≥15 字）→ 重复。子串意味着信息被完全包含，
 *   不管长度差多少都算重复；去重时保留内容最全的那条，就不会丢信息。
 *   15 字门槛是为了避免"好""收到"这类短句误判。
 */
export function isDuplicateContent(a: string, b: string): boolean {
  const na = normalizeForCompare(a);
  const nb = normalizeForCompare(b);
  if (!na || !nb) return false;
  if (na === nb) return true;

  const [shorter, longer] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (shorter.length < 15) return false;
  return longer.includes(shorter);
}

/** 在一组已有内容里找重复项，命中返回那条已有内容的下标，否则 -1 */
export function findDuplicateIndex(content: string, existing: string[]): number {
  for (let i = 0; i < existing.length; i++) {
    if (isDuplicateContent(content, existing[i])) return i;
  }
  return -1;
}
