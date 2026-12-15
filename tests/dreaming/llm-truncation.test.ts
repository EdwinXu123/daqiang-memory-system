/**
 * OpenClawLLM：被 max_tokens 截断时必须报错，不能把残缺内容当正常结果返回。
 * 用本地 http server 假装模型服务，避免连真模型。
 */
import * as http from "http";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const LOG_DIR = path.join(os.tmpdir(), `llm-log-test-${Date.now()}`);
process.env.LLM_LOG_DIR = LOG_DIR; // 必须在加载模块前设置（模块顶层读一次）

describe("OpenClawLLM 截断检测", () => {
  let server: http.Server;
  let port = 0;
  const replies: string[] = [];
  let OpenClawLLM: any;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      req.on("data", () => {});
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(replies.shift() ?? "{}");
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as any).port;

    ({ OpenClawLLM } = require("../../src/dreaming/llm"));
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(LOG_DIR, { recursive: true, force: true });
  });

  function makeLLM() {
    process.env.LLM_API_KEY = "test";
    process.env.LLM_MODEL = "test-model";
    process.env.LLM_BASE_URL = `http://127.0.0.1:${port}/v1`;
    delete process.env.FALLBACK_LLM_BASE_URL;
    delete process.env.FALLBACK_LLM_MODEL;
    return new OpenClawLLM();
  }

  it("finish_reason=length 时报错而不是返回残缺内容", async () => {
    replies.push(JSON.stringify({ choices: [{ message: { content: '{"a":1' }, finish_reason: "length" }] }));
    await expect(makeLLM().complete("hi")).rejects.toThrow(/截断/);
  });

  it("正常结束照常返回内容", async () => {
    replies.push(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }] }));
    await expect(makeLLM().complete("hi")).resolves.toBe('{"ok":true}');
  });
});
