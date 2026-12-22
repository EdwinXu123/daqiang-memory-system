/**
 * 语义查重的第二道闸（内容级护栏）。
 * 背景（2026-12-15 全库核验）：89 对向量相似度 ≥0.92 的记忆里，
 * 有 0.980 的「两次不同出差」、0.953 的「不同日期的做梦日志」，
 * 只按阈值判重会把新记忆静默丢弃（add 返回旧 id）。
 */
import { hasNumericConflict, tokenOverlap, containment, isCoveredBy } from "../../src/utils/content-normalize";

describe("hasNumericConflict", () => {
  it("不同日期的同类日志 → 冲突", () => {
    expect(hasNumericConflict(
      "2026/9/27 03:00:00 执行记忆系统做梦整理，运行 dist/cron-dream.js",
      "2026/9/30 03:00 运行 dist/cron-dream.js 做梦整理"
    )).toBe(true);
  });

  it("同一天、只是补了细节 → 不算冲突", () => {
    expect(hasNumericConflict(
      "2026/5/18 12:16:44 发现 config.ts 中 appId 写死",
      "2026/5/18 12:25 大强记忆系统配置冲突：config.ts 的 appId/appSecret"
    )).toBe(false);
  });

  it("不同版本号 → 冲突", () => {
    expect(hasNumericConflict(
      "DeepSeek-Harness 发布 v0.2.2-rc.3",
      "DeepSeek-Harness v0.2.3-alpha.3 发布新版"
    )).toBe(true);
  });

  it("没有数字 → 不冲突", () => {
    expect(hasNumericConflict("大哥去越南出差", "大哥去深圳出差")).toBe(false);
  });
});

describe("tokenOverlap", () => {
  it("同一件事换个说法 → 高重合", () => {
    const ov = tokenOverlap(
      "发现 Lance 版本兼容性问题：ProfileStore 写入 profiles 表报错 This dataset cannot be written",
      "发现 Lance 版本兼容性问题，profiles 表写入时报错 This dataset cannot be written by"
    );
    expect(ov).toBeGreaterThanOrEqual(0.3);
  });

  it("不同目的地 → 低重合", () => {
    const ov = tokenOverlap("大哥 8 月中旬去越南北宁省出差", "我去桥头的新友公司出差，去开会");
    expect(ov).toBeLessThan(0.3);
  });
});

describe("containment（不对称）", () => {
  it("短内容能被长内容覆盖，反之不行", () => {
    const short = "GUI 界面对话实际由 chuner-sidecar cli 进程处理，GUI 仅作为展示层。";
    const long = "2026/5/13 22:44:20，GUI 对话依赖 chuner-sidecar cli 进程。GUI 是界面，cli 负责模型推理和会话管理。GUI 启动后自动拉起 cli。";
    expect(containment(short, long)).toBeGreaterThan(containment(long, short));
  });
});

describe("isCoveredBy（写入查重的最终判据）", () => {
  it("不同日期的做梦日志：向量 0.953 但不能算重复", () => {
    expect(isCoveredBy(
      "2026/9/30 03:00 运行 `cd ~/Project/memory-system && node --max-old-space-size=4096 dist/cron-dream.js`",
      "2026/9/27 03:00:00 执行记忆系统做梦整理，运行命令 cd ~/Project/memory-system && node dist/cron-dream.js"
    )).toBe(false);
  });

  it("不同出差：向量 0.980 但不能算重复", () => {
    expect(isCoveredBy("我去桥头的新友公司出差，去开会", "2026 年 8 月中旬，大哥将前往越南北宁省出差。")).toBe(false);
  });

  it("新内容带独有细节 → 不覆盖，两条都留", () => {
    expect(isCoveredBy(
      "config.ts 中 appId、appSecret、encryptKey、verificationToken 四个字段统一改为 fs_.xxx || process.env.FEISHU_XXX",
      "2026/5/18 12:25 config.ts 中 appId 优先级错误导致抢 bot，需修改 appId、appSecret、encryptKey、verificationToken"
    )).toBe(false);
  });

  it("同一件事换个说法、没带来新信息 → 覆盖", () => {
    expect(isCoveredBy(
      "完成 Phase 2-4 性能优化，包括 request.js 错误码映射、分页加载限制（page≤100）、76 个中间件测试、77 个 API 端点 Swagger 文档补充。",
      "Phase 2-4 性能优化任务已完成，包含 5 个子任务：request.js 错误码映射、C4-5 分页加载限制、C6-3/4 中间件单元测试（76 个测试）、B Swagger 文档补充（77 个 API 端点）。"
    )).toBe(true);
  });
});
