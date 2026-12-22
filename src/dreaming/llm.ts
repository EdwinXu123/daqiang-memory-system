/**
 * LLM 客户端 - 调用 OpenClaw 主模型
 * 动态读取 OpenClaw 配置，自动使用主模型
 * 支持从 .env 文件读取 LLM_API_KEY、LLM_BASE_URL、LLM_MODEL
 */

import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import * as https from 'https';
import * as dotenv from "dotenv";

// 日志文件路径（data 目录下，每日轮转）；LLM_LOG_DIR 可覆盖，测试时指向临时目录
const DATA_DIR = process.env.LLM_LOG_DIR || path.join(__dirname, "..", "..", "data");
const CSV_HEADER = "timestamp,model,operation,prompt_len,status,duration_ms,error\n";
const RETAIN_DAYS = 7;  // 保留 7 天

/** 标准 CSV 字段转义 */
function escapeCSVField(field: string): string {
  if (field === null || field === undefined) return "";
  const str = String(field);
  if (str.includes(",") || str.includes('"') || str.includes("\n") || str.includes("\r")) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

// 获取当日日志文件路径
function getTodayLogFile(): string {
  const now = new Date();
  const dateStr = `${now.getFullYear()}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getDate()).padStart(2,'0')}`;
  return path.join(DATA_DIR, `llm_api_log_${dateStr}.csv`);
}

// 清理旧日志（保留 RETAIN_DAYS 天）
function cleanOldLogs(): void {
  try {
    const now = new Date();
    const files = fs.readdirSync(DATA_DIR).filter(f => f.startsWith('llm_api_log_') && f.endsWith('.csv'));
    for (const file of files) {
      const dateStr = file.replace('llm_api_log_', '').replace('.csv', '');
      const fileDate = new Date(`${dateStr.substring(0,4)}-${dateStr.substring(4,6)}-${dateStr.substring(6,8)}`);
      const daysDiff = (now.getTime() - fileDate.getTime()) / (1000 * 60 * 60 * 24);
      if (daysDiff > RETAIN_DAYS) {
        fs.unlinkSync(path.join(DATA_DIR, file));
        console.log(`[LLM Log] Deleted old log: ${file}`);
      }
    }
  } catch {}
}

// 写入 API 日志（追加到 CSV，每日轮转）
function logApiCall(model: string, operation: string, promptLen: number, status: number | string, durationMs: number, error?: string) {
  try {
    const now = new Date();
    const timestamp = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}`;
    const line = [timestamp, model, operation, promptLen, String(status), durationMs, escapeCSVField(error || '')].join(',');
    
    const logFile = getTodayLogFile();
    
    // 每天首次写入时清理旧日志
    if (!fs.existsSync(logFile)) {
      cleanOldLogs();
      fs.writeFileSync(logFile, CSV_HEADER);
    }
    fs.appendFileSync(logFile, line + '\n');
  } catch {}
}

// 加载 .env 文件（如果存在）
// __dirname = dist/dreaming/，所以需要上两级到项目根目录
const envPath = path.join(__dirname, "..", "..", ".env");
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath, override: true });
}

export interface LLMClient {
  complete(prompt: string, operation?: string): Promise<string>;
}

export interface OpenClawLLMConfig {
  model?: string;
  baseURL?: string;
  openclawConfigPath?: string;  // OpenClaw 配置文件路径
}

interface OpenClawConfig {
  agents?: {
    defaults?: {
      model?: {
        primary?: string;
      };
    };
  };
  models?: {
    providers?: Record<string, {
      baseUrl?: string;
      api?: string;
    }>;
  };
  auth?: {
    profiles?: Record<string, {
      apiKey?: string;
    }>;
  };
}

/**
 * OpenClaw LLM 客户端
 * 只从 .env 读取模型配置，不依赖 openclaw.json
 */
export class OpenClawLLM implements LLMClient {
  private model: string;
  private baseURL: string;
  private apiKey: string;
  private apiType: string;
  private fallback?: { model: string; baseURL: string; apiKey: string; apiType: string };
  // 默认 300 秒：0（不超时）在 socket 静默挂起时会让 Promise 永不 settle，整轮做梦挂死并占着锁
  private readonly requestTimeoutMs: number = Math.max(1, parseInt(process.env.LLM_TIMEOUT_SEC || "300", 10) || 300) * 1000;

  constructor(_config: OpenClawLLMConfig = {}) {
    // 必须从 .env 读取配置
    if (!process.env.LLM_API_KEY || !process.env.LLM_BASE_URL || !process.env.LLM_MODEL) {
      throw new Error("[OpenClawLLM] .env 缺少必要配置：LLM_API_KEY、LLM_BASE_URL、LLM_MODEL 必须全部设置");
    }

    const baseUrl = process.env.LLM_BASE_URL;
    this.model = process.env.LLM_MODEL;
    this.baseURL = baseUrl.includes("/anthropic") ? baseUrl : `${baseUrl}/chat/completions`;
    this.apiKey = process.env.LLM_API_KEY;
    this.apiType = baseUrl.includes("/anthropic") ? "anthropic-messages" : "openai-completions";

    // 可选兜底模型：主模型限流/不可用时自动切过去（一般是本机小模型）
    const fbBase = process.env.FALLBACK_LLM_BASE_URL;
    const fbModel = process.env.FALLBACK_LLM_MODEL;
    if (fbBase && fbModel) {
      this.fallback = {
        model: fbModel,
        baseURL: fbBase.includes("/anthropic") ? fbBase : `${fbBase}/chat/completions`,
        apiKey: process.env.FALLBACK_LLM_API_KEY || "local",
        apiType: fbBase.includes("/anthropic") ? "anthropic-messages" : "openai-completions",
      };
    }

    console.log(`[OpenClawLLM] 初始化: model=${this.model}, baseURL=${this.baseURL}${this.fallback ? `, fallback=${this.fallback.model}` : ""}`);
  }

  /**
   * 调用主模型；429/网络错误/5xx 重试耗尽后自动回退到兜底模型
   */
  async complete(prompt: string, operation = "unknown"): Promise<string> {
    try {
      return await this.completeWith(this.model, this.baseURL, this.apiKey, this.apiType, prompt, operation);
    } catch (error) {
      if (!this.fallback) throw error;
      console.warn(`[OpenClawLLM] 主模型(${this.model})不可用，回退到 ${this.fallback.model}: ${(error as Error).message.substring(0, 120)}`);
      return await this.completeWith(this.fallback.model, this.fallback.baseURL, this.fallback.apiKey, this.fallback.apiType, prompt, `${operation}_fallback`);
    }
  }

  private async completeWith(model: string, baseURL: string, apiKey: string, apiType: string, prompt: string, operation = "unknown"): Promise<string> {
    const maxRetries = 5;  // 最多5次重试
    const baseDelayMs = 1000;
    const globalTimeoutMs = 120000;  // 全局超时 2 分钟
    const startTime = Date.now();
    let lastError = "";

    // 尝试主模型
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // 检查全局超时
      if (Date.now() - startTime > globalTimeoutMs) {
        console.error(`[OpenClawLLM] 全局超时 ${globalTimeoutMs}ms 已超过，终止重试`);
        throw new Error(`LLM 调用超时：已超过全局超时 ${globalTimeoutMs}ms`);
      }

      if (attempt > 0) {
        const delay = this.getRetryDelay(attempt, baseDelayMs, lastError);
        console.log(`[OpenClawLLM] 主模型重试 ${attempt}/${maxRetries}，等待 ${delay}ms...`);
        await this.sleep(delay);
      }

      const reqStart = Date.now();
      try {
        const result = await this.doRequest(model, baseURL, apiKey, apiType, prompt, operation);
        logApiCall(model, `${operation}_attempt${attempt}`, prompt.length, 200, Date.now() - reqStart);
        return result;
      } catch (error) {
        lastError = (error as Error).message || String(error);
        const statusCode = this.extractStatusCode(lastError);
        const isRetryable = this.isRetryableError(statusCode, lastError);
        logApiCall(model, `${operation}_attempt${attempt}`, prompt.length, statusCode || lastError, Date.now() - reqStart, lastError.substring(0, 100));

        if (isRetryable && attempt < maxRetries) {
          console.warn(`[OpenClawLLM] 主模型错误(${statusCode || "network"})，将重试: ${lastError.substring(0, 100)}`);
          continue;
        }

        // 不可重试或已达最大重试次数，直接报错
        console.error("[OpenClawLLM] complete failed after max retries:", error);
        throw error;
      }
    }

    throw new Error("LLM 调用失败：已达最大重试次数");
  }

  /**
   * 判断是否可重试
   */
  private isRetryableError(statusCode: number | null, errMsg: string): boolean {
    if (statusCode === null) {
      // 网络错误通常可重试
      const networkErrors = ["ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "ECONNREFUSED", "socket hang up", "network", "timeout"];
      return networkErrors.some(e => errMsg.includes(e));
    }
    // 429限流、5xx服务端错误、529 overload 都重试
    return statusCode === 429 || statusCode === 529 || statusCode >= 500;
  }

  /**
   * 计算重试延迟
   * 优先使用 429 响应中的 Retry-After 值，否则用指数退避
   */
  private getRetryDelay(attempt: number, baseDelayMs: number, errMsg: string): number {
    // 优先用 Retry-After 头（秒）
    const retryAfterSec = this.extractRetryAfter(errMsg);
    if (retryAfterSec > 0) {
      return retryAfterSec * 1000;
    }
    // 429 退避：1s → 2s → 4s → 8s → 16s（最多5次）
    const delays = [1000, 2000, 4000, 8000, 16000];
    return delays[Math.min(attempt - 1, delays.length - 1)] ?? 16000;
  }

  /**
   * 从错误信息提取 Retry-After 秒数（秒）
   */
  private extractRetryAfter(errMsg: string): number {
    const match = errMsg.match(/Retry-After[:\s]*(\d+)/i);
    if (match) {
      const seconds = parseInt(match[1]);
      if (seconds > 0 && seconds <= 300) return seconds;  // 最多等5分钟
    }
    return 0;
  }

  /**
   * 从错误信息提取状态码
   */
  private extractStatusCode(errMsg: string): number | null {
    const match = errMsg.match(/\b(\d{3})\b/);
    if (!match) return null;
    const code = parseInt(match[1]);
    // 只返回有效的 HTTP 状态码 (100-599)
    return (code >= 100 && code <= 599) ? code : null;
  }

  /**
   * 睡眠
   */
  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * 实际执行 HTTP 请求
   */
  private async doRequest(model: string, baseURL: string, apiKey: string | undefined, apiType: string, prompt: string, operation = "unknown"): Promise<string> {
    let body: Record<string, any>;
    let headers: Record<string, string> = { "Content-Type": "application/json" };

    // 输出上限可配：默认值按「一批碎片的 JSON 摘要」估，2000 不够时会静默截断
    const maxTokens = (() => {
      const raw = Number.parseInt(process.env.DREAM_LLM_MAX_TOKENS ?? "", 10);
      return Number.isFinite(raw) && raw > 0 ? raw : 4000;
    })();

    if (apiType === "anthropic-messages") {
      const modelId = model.includes("/") ? model.split("/")[1] : model;
      body = { model: modelId, messages: [{ role: "user", content: prompt }], max_tokens: maxTokens };
      if (apiKey) headers["x-api-key"] = apiKey;
    } else {
      body = {
        model,
        messages: [
          { role: "system", content: "你是一个记忆整理助手，只返回 JSON，不要有其他文字。" },
          { role: "user", content: prompt }
        ],
        temperature: 0.7,
        max_tokens: maxTokens
      };
      if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
    }

    const url = new URL(baseURL);
    const postData = JSON.stringify(body);
    const isHttps = url.protocol === "https:";
    const client = isHttps ? https : http;
    const reqOptions = {
      hostname: url.hostname,
      port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method: "POST",
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(postData), ...headers }
    };

    const responseData = await new Promise<string>((resolve, reject) => {
      const req = client.request(reqOptions, (res) => {
        let data = '';
        // 响应流也要挂 error：没监听时 socket 异常会变成未捕获异常，或让 Promise 永不 settle
        res.on('error', (err: Error) => reject(err));
        res.on('data', (chunk: Buffer) => { data += chunk.toString(); });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(`LLM API error: ${res.statusCode} - ${data}`));
          } else {
            resolve(data);
          }
        });
      });
      // 超时控制：使用 setTimeout + req.destroy() 可靠终止请求
      // timedOut 必须声明在 if 外层，让 error handler 能访问
      let timedOut = false;
      if (this.requestTimeoutMs > 0) {
        const timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`LLM API timeout after ${this.requestTimeoutMs}ms`));
          // 确保连接被关闭，防止 callback 继续执行
          try { req.destroy(); } catch { /* ignore */ }
        }, this.requestTimeoutMs);
        req.once('close', () => clearTimeout(timer));
      }
      req.on('error', (err) => {
        // 如果已经因超时 reject 了，忽略后续 error（destroy 后会有 ECONNRESET）
        if (timedOut) return;
        reject(err);
      });
      req.write(postData);
      req.end();
    });

    const parsed = JSON.parse(responseData);
    // 被 max_tokens 截断时必须报错：截断的 JSON 解析出来是残缺的，静默继续会丢记忆
    const truncated =
      apiType === "anthropic-messages"
        ? parsed.stop_reason === "max_tokens"
        : parsed.choices?.[0]?.finish_reason === "length";
    if (truncated) {
      throw new Error(`LLM 输出被 max_tokens 截断（finish_reason=length），本轮结果不完整`);
    }
    return apiType === "anthropic-messages"
      ? parsed.content?.[0]?.text || ""
      : parsed.choices?.[0]?.message?.content || parsed.content || "";
  }

  /**
   * 检查服务是否可用
   */
  async healthCheck(): Promise<boolean> {
    try {
      const response = await fetch(this.baseURL.replace("/chat/completions", "").replace("/v1/messages", ""), {
        method: "GET"
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}

/**
 * 创建 LLM 客户端
 */
export function createLLMClient(config?: OpenClawLLMConfig): LLMClient {
  return new OpenClawLLM(config);
}
