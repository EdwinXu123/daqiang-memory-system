import { sanitizeSkillDirName } from "../../src/dreaming/skill-extractor";
import * as path from "path";

describe("sanitizeSkillDirName", () => {
  it("普通名字原样保留", () => {
    expect(sanitizeSkillDirName("lancedb-schema-fix")).toBe("lancedb-schema-fix");
    expect(sanitizeSkillDirName("飞书表格渲染")).toBe("飞书表格渲染");
  });

  it("路径穿越被压平成单层目录名", () => {
    for (const evil of ["../../etc/cron.d", "..", ".", "/etc/passwd", "a/../../b"]) {
      const safe = sanitizeSkillDirName(evil);
      expect(safe).not.toContain("/");
      expect(safe).not.toContain("\\");
      expect(safe.startsWith(".")).toBe(false);
      // 拼出来的路径必须还在根目录里
      const root = "/tmp/skills-root";
      const resolved = path.resolve(path.join(root, safe, "SKILL.md"));
      expect(resolved.startsWith(root + path.sep)).toBe(true);
    }
  });

  it("空字节和控制字符被清掉", () => {
    expect(sanitizeSkillDirName("ab\u0000cd\n")).toBe("ab-cd");
  });

  it("超长名字被截断", () => {
    expect(sanitizeSkillDirName("x".repeat(500)).length).toBe(64);
  });
});
