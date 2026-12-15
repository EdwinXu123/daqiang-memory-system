import { isConversationLog } from "../../src/dreaming/consolidate";

describe("isConversationLog", () => {
  it("认得 summarize prompt 产出的流水账摘要", () => {
    expect(isConversationLog("[对话流水账] 10-24 傍晚：飞书消息格式排查、系统测试")).toBe(true);
    expect(isConversationLog("- [对话流水账] 10-24：两个程序员笑话")).toBe(true);
  });

  it("认得 USER/ASSISTANT 原文", () => {
    expect(isConversationLog("USER: 帮我看下网盘")).toBe(true);
    expect(isConversationLog("  助手：好的")).toBe(true);
  });

  it("普通事实不误判", () => {
    expect(isConversationLog("大哥把网盘部署在腾讯云东京的机器上")).toBe(false);
    expect(isConversationLog("大哥要求总结里带上对话流水账这一条")).toBe(false);
  });
});
