/**
 * 安全脱敏模块
 * 
 * 自动检测并脱敏敏感信息（API key、token、密码等），防止泄露到记忆系统。
 * 
 * 设计原则：
 * - 只替换高置信度匹配，避免误伤正常内容
 * - 保留格式（长度不变），方便调试
 * - 生成脱敏报告，记录变更
 */

export interface SanitizationReport {
  changed: boolean;
  textRedactions: number;
  keyRedactions: number;
  blockedSecretHits: number;
  depthRedactions: number;
}

// Secret 模式定义
interface SecretPattern {
  name: string;
  regex: RegExp;
  replacement: string;
}

const SECRET_PATTERNS: SecretPattern[] = [
  // GitHub PAT（ghp_ / gho_ / ghs_ / ghu_ / github_pat_）
  { name: "github_pat", regex: /\b(?:gh[pousr]_[a-zA-Z0-9]{36}|github_pat_[a-zA-Z0-9_]{22,})\b/g, replacement: "ghp_[REDACTED]" },
  // OpenAI / Anthropic 等 API Key（sk-，允许中间有 -，如 sk-proj-、sk-ant-）
  { name: "openai_key", regex: /\bsk-[a-zA-Z0-9][a-zA-Z0-9_-]{18,}/g, replacement: "[REDACTED_API_KEY]" },
  // Slack token
  { name: "slack_token", regex: /\bxox[abprs]-[a-zA-Z0-9-]{10,}/g, replacement: "[REDACTED_SLACK_TOKEN]" },
  // Google API key
  { name: "google_api_key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g, replacement: "[REDACTED_GOOGLE_KEY]" },
  // JWT
  { name: "jwt", regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, replacement: "[REDACTED_JWT]" },
  // Bearer token
  { name: "bearer_token", regex: /Bearer\s+[a-zA-Z0-9\-_\.]+/gi, replacement: "Bearer [REDACTED]" },
  // Basic auth
  { name: "basic_auth", regex: /Basic\s+[A-Za-z0-9+\/=]{8,}/gi, replacement: "Basic [REDACTED]" },
  // API key / api_key
  { name: "api_key", regex: /(api[_-]?key)["\s:=]+["']?([a-zA-Z0-9\-_]{8,})["']?/gi, replacement: "$1=[REDACTED]" },
  // Secret / secret_key
  { name: "secret", regex: /(secret|secret[_-]?key)["\s:=]+["']?([^\s,}"'}]{8,})["']?/gi, replacement: "$1=[REDACTED]" },
  // Password / passwd
  { name: "password", regex: /(password|passwd)["\s:=]+["']?([^\s,}"'}]{4,})["']?/gi, replacement: "$1=[REDACTED]" },
  // Token / auth_token
  { name: "token", regex: /(auth[_-]?token|access[_-]?token)["\s:=]+["']?([a-zA-Z0-9\-_]{8,})["']?/gi, replacement: "$1=[REDACTED]" },
  // AWS Access Key
  { name: "aws_key", regex: /AKIA[0-9A-Z]{16}/g, replacement: "[REDACTED_AWS_KEY]" },
  // Database connection string（含 rediss://、带用户名密码的 URL）
  { name: "db_conn", regex: /((?:mysql|postgres|postgresql|mongodb(?:\+srv)?|rediss?|redis|amqp):\/\/)[^\s"'<>]+/gi, replacement: "$1[REDACTED_CONN_STRING]" },
  // PEM 私钥
  { name: "pem_private_key", regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/g, replacement: "[REDACTED_PRIVATE_KEY]" },
  // Feishu Webhook
  { name: "feishu_webhook", regex: /https:\/\/open\.feishu\.cn\/open-apis\/bot\/v3\/hook\/[a-zA-Z0-9\-]+/g, replacement: "[REDACTED_FEISHU_WEBHOOK]" },
];

export class SafetyModule {
  /**
   * 检查文本是否包含疑似 secret
   */
  hasLikelySecret(text: string): boolean {
    // 正则带 /g，test() 会推进 lastIndex，同一 pattern 下次调用可能从中间开始而漏判
    return SECRET_PATTERNS.some(p => {
      p.regex.lastIndex = 0;
      return p.regex.test(text);
    });
  }

  /**
   * 对纯文本进行脱敏
   */
  sanitizeText(text: string): { value: string; report: SanitizationReport } {
    if (!text) return { value: text, report: this._emptyReport() };

    let result = text;
    const report: SanitizationReport = this._emptyReport();
    
    for (const pattern of SECRET_PATTERNS) {
      const matches = result.match(pattern.regex);
      if (matches && matches.length > 0) {
        result = result.replace(pattern.regex, pattern.replacement);
        report.textRedactions += matches.length;
        report.changed = true;
      }
    }

    return { value: result, report };
  }

  /**
   * 递归脱敏 JSON 对象
   */
  sanitizeJson<T>(value: T): { value: T; report: SanitizationReport } {
    const report: SanitizationReport = this._emptyReport();
    
    // 逐条累加，不能用 Object.assign：后一个干净字符串会把 changed 重置成 false、计数归零
    const mergeReport = (r: SanitizationReport): void => {
      report.changed = report.changed || r.changed;
      report.textRedactions += r.textRedactions;
      report.keyRedactions += r.keyRedactions;
      report.blockedSecretHits += r.blockedSecretHits;
      report.depthRedactions += r.depthRedactions;
    };

    const sanitizeValue = (v: unknown): any => {
      if (typeof v === "string") {
        const sanitized = this.sanitizeText(v);
        mergeReport(sanitized.report);
        return sanitized.value;
      }
      if (Array.isArray(v)) {
        return v.map(sanitizeValue);
      }
      if (v !== null && typeof v === "object") {
        const obj: Record<string, any> = {};
        for (const [k, val] of Object.entries(v)) {
          obj[k] = sanitizeValue(val);
        }
        return obj;
      }
      return v;
    };

    return { value: sanitizeValue(value) as T, report };
  }

  /**
   * 脱敏 Fragment
   */
  sanitizeFragment(fragment: { content?: string; tags?: string[] }): { value: string; report: SanitizationReport } {
    const report: SanitizationReport = this._emptyReport();
    
    // 脱敏 content
    if (fragment.content) {
      const sanitized = this.sanitizeText(fragment.content);
      fragment.content = sanitized.value;
      Object.assign(report, sanitized.report);
    }

    // 脱敏 tags（如果有）
    if (fragment.tags && Array.isArray(fragment.tags)) {
      fragment.tags = fragment.tags.map((tag: string) => {
        if (typeof tag === "string") {
          return this.sanitizeText(tag).value;
        }
        return tag;
      });
    }

    return { value: JSON.stringify(fragment) ?? "", report };
  }

  /**
   * 脱敏 Memory
   */
  sanitizeMemory(memory: { content?: string; tags?: string[] }): { value: string; report: SanitizationReport } {
    const report: SanitizationReport = this._emptyReport();
    
    if (memory.content) {
      const sanitized = this.sanitizeText(memory.content);
      memory.content = sanitized.value;
      Object.assign(report, sanitized.report);
    }

    if (memory.tags && Array.isArray(memory.tags)) {
      memory.tags = memory.tags.map((tag: string) => {
        if (typeof tag === "string") {
          return this.sanitizeText(tag).value;
        }
        return tag;
      });
    }

    return { value: JSON.stringify(memory) ?? "", report };
  }

  /**
   * 通用内容脱敏
   */
  sanitizeContent(content: string): { value: string; report: SanitizationReport } {
    return this.sanitizeText(content);
  }

  private _emptyReport(): SanitizationReport {
    return {
      changed: false,
      textRedactions: 0,
      keyRedactions: 0,
      blockedSecretHits: 0,
      depthRedactions: 0,
    };
  }
}
