/**
 * OpenClawLLM 客户端：正常响应 / HTTP 错误码 / 429 退避重试 / 超时 /
 * fallback 模型 / anthropic 风格 baseURL / 响应缺字段容错 / CSV 日志。
 * 用本地 http 假服务器假装模型服务，不连真实网络。
 */
import * as http from "http";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const LOG_DIR = path.join(os.tmpdir(), `llm-client-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.LLM_LOG_DIR = LOG_DIR; // 模块顶层读一次，必须在 require 前设置

interface CapturedRequest {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

interface Action {
  status?: number;
  body?: any;
  raw?: string;
  headers?: Record<string, string>;
  hang?: boolean;    // 永不响应，模拟超时
  delayMs?: number;
}

type Responder = (index: number, req: CapturedRequest) => Action;

const openaiReply = (content: string): Action => ({
  status: 200,
  body: { choices: [{ message: { content }, finish_reason: "stop" }] },
});

describe("OpenClawLLM 客户端", () => {
  let server: http.Server;
  let port = 0;
  const requests: CapturedRequest[] = [];
  let responder: Responder;
  let OpenClawLLM: any;
  let warnSpy: jest.SpyInstance;

  beforeAll(async () => {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString();
        let body: any = raw;
        try { body = JSON.parse(raw); } catch { /* 保留原始文本 */ }
        const captured: CapturedRequest = { path: req.url || "", headers: req.headers, body };
        requests.push(captured);
        const action = responder(requests.length - 1, captured);
        if (action.hang) return; // 挂着不响应，由客户端超时中断
        const send = () => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(action.status ?? 200, { "Content-Type": "application/json", ...(action.headers || {}) });
          res.end(action.raw ?? JSON.stringify(action.body ?? {}));
        };
        if (action.delayMs) setTimeout(send, action.delayMs);
        else send();
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as any).port;

    ({ OpenClawLLM } = require("../../src/dreaming/llm"));

    jest.spyOn(console, "log").mockImplementation(() => {});
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    (server as any).closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(LOG_DIR, { recursive: true, force: true });
  });

  beforeEach(() => {
    requests.length = 0;
    warnSpy.mockClear();
    responder = () => openaiReply("ok");
  });

  /** 每个用例都从干净的环境变量开始（.env 已在 require 时覆盖过一轮） */
  function makeLLM(env: Record<string, string | undefined> = {}) {
    const values: Record<string, string | undefined> = {
      LLM_API_KEY: "test-key",
      LLM_MODEL: "test-model",
      LLM_BASE_URL: `http://127.0.0.1:${port}/v1`,
      FALLBACK_LLM_BASE_URL: undefined,
      FALLBACK_LLM_MODEL: undefined,
      FALLBACK_LLM_API_KEY: undefined,
      LLM_TIMEOUT_SEC: undefined,
      DREAM_LLM_MAX_TOKENS: undefined,
      ...env,
    };
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return new OpenClawLLM();
  }

  // ---- 构造 & 日志 ----

  it("缺少 LLM_API_KEY 时构造即报错", () => {
    expect(() => makeLLM({ LLM_API_KEY: undefined })).toThrow(/缺少必要配置/);
  });

  it("缺少 LLM_BASE_URL 时构造即报错", () => {
    expect(() => makeLLM({ LLM_BASE_URL: undefined })).toThrow(/缺少必要配置/);
  });

  it("createLLMClient 工厂返回 OpenClawLLM 实例", () => {
    makeLLM();
    const { createLLMClient } = require("../../src/dreaming/llm");
    expect(createLLMClient()).toBeInstanceOf(OpenClawLLM);
  });

  it("API 调用写入 CSV 日志，并清理 7 天前的旧日志", async () => {
    const now = new Date();
    const dateStr = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
    const todayFile = path.join(LOG_DIR, `llm_api_log_${dateStr}.csv`);
    fs.rmSync(todayFile, { force: true });
    const oldFile = path.join(LOG_DIR, "llm_api_log_20000101.csv");
    fs.writeFileSync(oldFile, "old\n");

    await makeLLM().complete("hi", "unit");

    expect(fs.existsSync(oldFile)).toBe(false);
    const csv = fs.readFileSync(todayFile, "utf8");
    expect(csv.split("\n")[0]).toBe("timestamp,model,operation,prompt_len,status,duration_ms,error");
    expect(csv).toContain(",test-model,unit_attempt0,2,200,");
  });

  // ---- 正常响应 ----

  it("正常响应：解析 choices[0].message.content，请求体与鉴权头正确", async () => {
    responder = () => openaiReply('{"ok":true}');
    await expect(makeLLM().complete("整理一下", "dream")).resolves.toBe('{"ok":true}');

    expect(requests).toHaveLength(1);
    const req = requests[0];
    expect(req.path).toBe("/v1/chat/completions");
    expect(req.headers["authorization"]).toBe("Bearer test-key");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.body.model).toBe("test-model");
    expect(req.body.temperature).toBe(0.7);
    expect(req.body.max_tokens).toBe(4000);
    expect(req.body.messages).toHaveLength(2);
    expect(req.body.messages[0].role).toBe("system");
    expect(req.body.messages[1]).toEqual({ role: "user", content: "整理一下" });
  });

  it("DREAM_LLM_MAX_TOKENS 覆盖输出上限，非法值回落 4000", async () => {
    await makeLLM({ DREAM_LLM_MAX_TOKENS: "1234" }).complete("a");
    await makeLLM({ DREAM_LLM_MAX_TOKENS: "abc" }).complete("b");
    expect(requests.map(r => r.body.max_tokens)).toEqual([1234, 4000]);
  });

  // ---- 错误码 & 重试 ----

  it("HTTP 4xx：抛错带状态码且不重试", async () => {
    responder = () => ({ status: 400, raw: 'bad, request "x"' });
    await expect(makeLLM().complete("hi")).rejects.toThrow(/LLM API error: 400/);
    expect(requests).toHaveLength(1);
  });

  it("429 限流：指数退避重试一次后成功", async () => {
    responder = (i) => i === 0 ? { status: 429, body: { error: "rate limited" } } : openaiReply("retried");
    const llm = makeLLM();
    const sleepSpy = jest.spyOn(llm, "sleep");

    await expect(llm.complete("hi")).resolves.toBe("retried");

    expect(requests).toHaveLength(2);
    expect(sleepSpy).toHaveBeenCalledWith(1000);
    expect(warnSpy.mock.calls.some(c => String(c[0]).includes("将重试"))).toBe(true);
  });

  it("429 带 Retry-After 时优先用响应里的秒数", async () => {
    responder = (i) => i === 0
      ? { status: 429, raw: `${JSON.stringify({ error: "slow down" })}\nRetry-After: 2` }
      : openaiReply("ok");
    const llm = makeLLM();
    const sleepSpy = jest.spyOn(llm, "sleep").mockResolvedValue(undefined);

    await expect(llm.complete("hi")).resolves.toBe("ok");
    expect(sleepSpy).toHaveBeenCalledWith(2000);
  });

  it("5xx：重试耗尽后抛错（无 fallback）", async () => {
    responder = () => ({ status: 500, body: { error: "boom" } });
    const llm = makeLLM();
    jest.spyOn(llm, "sleep").mockResolvedValue(undefined);

    await expect(llm.complete("hi")).rejects.toThrow(/500/);
    expect(requests).toHaveLength(6); // 首次 + 5 次重试
  });

  it("网络错误（ECONNREFUSED）视为可重试，重试耗尽后抛错", async () => {
    const llm = makeLLM({ LLM_BASE_URL: "http://127.0.0.1:1/v1" });
    jest.spyOn(llm, "sleep").mockResolvedValue(undefined);

    await expect(llm.complete("hi")).rejects.toThrow(/ECONNREFUSED/);
  });

  it("请求超时：按 LLM_TIMEOUT_SEC 中断当前请求并重试", async () => {
    responder = (i) => i === 0 ? { hang: true } : openaiReply("after-timeout");
    const llm = makeLLM({ LLM_TIMEOUT_SEC: "1" });

    await expect(llm.complete("hi")).resolves.toBe("after-timeout");
    expect(requests.length).toBe(2);
  }, 15000);

  // ---- fallback 模型 ----

  it("主模型 4xx 时回退到 fallback 模型", async () => {
    responder = (_i, req) => req.path.startsWith("/fb")
      ? openaiReply("from-fallback")
      : { status: 400, body: { error: "bad" } };
    const llm = makeLLM({
      FALLBACK_LLM_BASE_URL: `http://127.0.0.1:${port}/fb`,
      FALLBACK_LLM_MODEL: "tiny-local",
    });

    await expect(llm.complete("hi", "dream")).resolves.toBe("from-fallback");

    expect(requests).toHaveLength(2);
    expect(requests[1].path).toBe("/fb/chat/completions");
    expect(requests[1].body.model).toBe("tiny-local");
    expect(requests[1].headers["authorization"]).toBe("Bearer local");
  });

  it("主模型 5xx 重试耗尽后回退到 fallback 模型", async () => {
    responder = (_i, req) => req.path.startsWith("/fb")
      ? openaiReply("fb-after-5xx")
      : { status: 503, body: { error: "down" } };
    const llm = makeLLM({
      FALLBACK_LLM_BASE_URL: `http://127.0.0.1:${port}/fb`,
      FALLBACK_LLM_MODEL: "tiny-local",
    });
    jest.spyOn(llm, "sleep").mockResolvedValue(undefined);

    await expect(llm.complete("hi")).resolves.toBe("fb-after-5xx");
    expect(requests.filter(r => !r.path.startsWith("/fb"))).toHaveLength(6);
  });

  // ---- anthropic 风格 ----

  it("anthropic 风格 baseURL：不拼 /chat/completions，用 x-api-key，model 去掉前缀", async () => {
    responder = () => ({ status: 200, body: { content: [{ type: "text", text: "claude 回复" }], stop_reason: "end_turn" } });
    const llm = makeLLM({
      LLM_BASE_URL: `http://127.0.0.1:${port}/anthropic`,
      LLM_MODEL: "anthropic/claude-3",
      LLM_API_KEY: "sk-ant",
    });

    await expect(llm.complete("你好")).resolves.toBe("claude 回复");

    const req = requests[0];
    expect(req.path).toBe("/anthropic");
    expect(req.headers["x-api-key"]).toBe("sk-ant");
    expect(req.headers["authorization"]).toBeUndefined();
    expect(req.body.model).toBe("claude-3");
    expect(req.body.messages).toEqual([{ role: "user", content: "你好" }]);
    expect(req.body.max_tokens).toBe(4000);
  });

  it("anthropic stop_reason=max_tokens 也按截断报错", async () => {
    responder = () => ({ status: 200, body: { content: [{ text: "partial" }], stop_reason: "max_tokens" } });
    const llm = makeLLM({ LLM_BASE_URL: `http://127.0.0.1:${port}/anthropic` });

    await expect(llm.complete("hi")).rejects.toThrow(/截断/);
  });

  // ---- 响应缺字段容错 ----

  it("响应缺字段时容错为空字符串", async () => {
    responder = () => ({ status: 200, body: {} });
    await expect(makeLLM().complete("hi")).resolves.toBe("");

    responder = () => ({ status: 200, body: { content: "裸 content" } });
    await expect(makeLLM().complete("hi")).resolves.toBe("裸 content");

    responder = () => ({ status: 200, body: { choices: [{ message: {} }] } });
    await expect(makeLLM().complete("hi")).resolves.toBe("");

    responder = () => ({ status: 200, body: { stop_reason: "end_turn" } });
    await expect(
      makeLLM({ LLM_BASE_URL: `http://127.0.0.1:${port}/anthropic` }).complete("hi")
    ).resolves.toBe("");
  });

  // ---- 健康检查 ----

  it("healthCheck：服务可用返回 true，连不上返回 false", async () => {
    responder = () => ({ status: 200, body: { ok: true } });
    await expect(makeLLM().healthCheck()).resolves.toBe(true);
    expect(requests[0].path).toBe("/v1");

    await expect(makeLLM({ LLM_BASE_URL: "http://127.0.0.1:1/v1" }).healthCheck()).resolves.toBe(false);
  });
});
