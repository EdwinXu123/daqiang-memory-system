import { isTableNotFound } from "../../src/data/lancedb";

describe("isTableNotFound", () => {
  it("认得 LanceDB 真实的表不存在错误", () => {
    // 实测 @lancedb/lancedb 的原文
    expect(isTableNotFound(new Error("Table 'nope' was not found"))).toBe(true);
  });

  it("其它错误不能当成表不存在", () => {
    expect(isTableNotFound(new Error("lance error: IO error: permission denied"))).toBe(false);
    expect(isTableNotFound(new Error("Schema mismatch: expected Utf8, got Int64"))).toBe(false);
    expect(isTableNotFound(undefined)).toBe(false);
  });
});
