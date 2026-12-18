/**
 * SafetyModule：敏感信息脱敏。
 * 关注点是「别把 secret 写进记忆库」，所以每条规则都断言真实输出。
 */
import { SafetyModule } from "../../src/utils/safety";

describe("SafetyModule", () => {
  const safety = new SafetyModule();

  it("空文本原样返回，报告为空", () => {
    const r = safety.sanitizeText("");
    expect(r.value).toBe("");
    expect(r.report).toEqual({
      changed: false, textRedactions: 0, keyRedactions: 0, blockedSecretHits: 0, depthRedactions: 0,
    });
  });

  it.each([
    ["GitHub PAT", "我的 token 是 ghp_" + "a".repeat(36), "ghp_[REDACTED]"],
    ["OpenAI key", "key=sk-" + "b".repeat(24), "[REDACTED_API_KEY]"],
    ["Bearer token", "Authorization: Bearer abc.def-123", "Bearer [REDACTED]"],
    ["api_key", "api_key=abcdef12345678", "api_key=[REDACTED]"],
    ["secret", "secret_key: supersecretvalue", "secret_key=[REDACTED]"],
    ["password", "password=hunter2", "password=[REDACTED]"],
    ["auth_token", "auth_token=abcd1234efgh", "auth_token=[REDACTED]"],
    ["AWS key", "AKIA" + "ABCDEFGHIJKLMNOP", "[REDACTED_AWS_KEY]"],
    ["数据库连接串", "postgres://user:pass@host:5432/db", "postgres://[REDACTED_CONN_STRING]"],
    ["飞书 webhook", "https://open.feishu.cn/open-apis/bot/v3/hook/abcdef-1234", "[REDACTED_FEISHU_WEBHOOK]"],
  ])("脱敏 %s", (_name, input, expected) => {
    const r = safety.sanitizeText(input);
    expect(r.value).toContain(expected);
    expect(r.report.changed).toBe(true);
    expect(r.report.textRedactions).toBeGreaterThan(0);
  });

  it("同一段文本里多个 secret 都被替换，计数累加", () => {
    const r = safety.sanitizeText("ghp_" + "a".repeat(36) + " 和 sk-" + "b".repeat(24));
    expect(r.value).not.toContain("ghp_aaaa");
    expect(r.value).not.toContain("sk-bbbb");
    expect(r.report.textRedactions).toBe(2);
  });

  it("干净文本不改动，changed=false", () => {
    const r = safety.sanitizeText("大哥今天想喝咖啡");
    expect(r.value).toBe("大哥今天想喝咖啡");
    expect(r.report.changed).toBe(false);
  });

  it("hasLikelySecret 连续调用不会因 lastIndex 漏判", () => {
    const text = "ghp_" + "a".repeat(36);
    expect(safety.hasLikelySecret(text)).toBe(true);
    expect(safety.hasLikelySecret(text)).toBe(true); // 第二次仍要命中
    expect(safety.hasLikelySecret("普通文本")).toBe(false);
  });

  it("sanitizeJson 递归处理对象、数组、字符串，其余原样", () => {
    const input = {
      a: "sk-" + "c".repeat(24),
      nested: { list: ["Bearer xyz", 42, null, true] },
      n: 1,
    };
    const { value, report } = safety.sanitizeJson(input);
    // 注意：签名写的是 string，实际返回的还是对象（只有 sanitizeFragment/Memory 才 JSON.stringify）
    const parsed = value as unknown as typeof input;
    expect(parsed.a).toBe("[REDACTED_API_KEY]");
    expect(parsed.nested.list[0]).toBe("Bearer [REDACTED]");
    expect(parsed.nested.list[1]).toBe(42);
    expect(parsed.nested.list[2]).toBeNull();
    expect(parsed.n).toBe(1);
    expect(report.changed).toBe(true);
  });

  it("sanitizeFragment 就地改 content 与 tags，返回 JSON 字符串", () => {
    const fragment: any = { content: "password=hunter2", tags: ["sk-" + "d".repeat(24), 123] };
    const { value, report } = safety.sanitizeFragment(fragment);
    expect(fragment.content).toBe("password=[REDACTED]");
    expect(fragment.tags[0]).toBe("[REDACTED_API_KEY]");
    expect(fragment.tags[1]).toBe(123); // 非字符串原样
    expect(JSON.parse(value).content).toBe("password=[REDACTED]");
    expect(report.changed).toBe(true);
  });

  it("sanitizeFragment 处理没有 content/tags 的对象", () => {
    const r = safety.sanitizeFragment({});
    expect(JSON.parse(r.value)).toEqual({});
    expect(r.report.changed).toBe(false);
  });

  it("sanitizeMemory 就地改 content 与 tags", () => {
    const memory: any = { content: "auth_token=abcd1234efgh", tags: ["普通标签"] };
    const { value } = safety.sanitizeMemory(memory);
    expect(memory.content).toBe("auth_token=[REDACTED]");
    expect(JSON.parse(value).tags).toEqual(["普通标签"]);
  });

  it("sanitizeMemory 处理非字符串 tag", () => {
    const memory: any = { tags: [42] };
    expect(() => safety.sanitizeMemory(memory)).not.toThrow();
    expect(memory.tags[0]).toBe(42);
  });

  it("sanitizeContent 等价于 sanitizeText", () => {
    const text = "secret=abcdefgh";
    expect(safety.sanitizeContent(text)).toEqual(safety.sanitizeText(text));
  });
});
