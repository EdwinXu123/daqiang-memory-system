/**
 * 配置文件
 */

import * as path from "path";
import * as fs from "fs";
import * as dotenv from "dotenv";

function getEnvPath(): string {
  return path.join(__dirname, "..", "..", ".env");
}

function reloadDotEnv(): void {
  const envPath = getEnvPath();
  if (fs.existsSync(envPath)) {
    // override:false：运行时已设置的环境变量（测试/调用方）优先，不能被磁盘上的 .env 覆盖
    dotenv.config({ path: envPath, override: false });
  }
}

// 相对于 dist/config/ 的 data 目录路径
const DATA_DIR = path.join(__dirname, "..", "..", "data", "raw_fragments_db.lance");
const ARCHIVE_DIR = path.join(__dirname, "..", "..", "archive");
const MEMORY_MD_PATH = path.join(__dirname, "..", "..", "DREAM_MEMORY.md");

export interface Config {
  embedding: {
    provider: "openai";
    model: string;
    baseURL: string;
    dimension: number;
  };
  retrieval: {
    topK: number;
    vectorWeight: number;
    keywordWeight: number;
    mmrLambda: number;
    minScore?: number;
    fusionMode?: "weighted" | "rrf";
    l4Fallback?: "auto" | "always" | "off";
    llmRerank?: "off" | "auto";
    useBM25?: boolean;
  };
  dreaming: {
    scheduledMode: "on" | "off";
    maxMemoryTextLines: number;
    scheduledHour: number;
    ttlDays: number; // 碎片过期天数
  };
  storage: {
    dataDir: string;
    archiveDir: string;
    memoryMdPath: string;
    lockFilePath: string;
  };
  llm: {
    provider: "openclaw";
    model: string;
    baseURL: string;
  };
}

export function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseMode(value: string | undefined): "on" | "off" {
  return value === "off" ? "off" : "on";
}

function buildDefaultConfig(): Config {
  const scheduledMode = parseMode(process.env.DREAM_SCHEDULED_MODE);
  // 注意：0 点是合法值，不能用 parsePositiveInt（它把 0 当无效值退回默认 3）
  const hourRaw = Number.parseInt(process.env.DREAM_SCHEDULED_HOUR ?? "", 10);
  const scheduledHour = Math.min(23, Math.max(0, Number.isFinite(hourRaw) ? hourRaw : 3));
  const lockFilePath = path.join(path.dirname(DATA_DIR), ".dream_process.lock");

  return {
    embedding: {
      provider: "openai",
      model: "bge-m3-mlx-4bit",
      baseURL: "http://localhost:28789/v1",
      dimension: 1024
    },
    retrieval: {
      topK: 10,
      vectorWeight: 0.7,
      keywordWeight: 0.3,
      mmrLambda: 0.5,
      minScore: 0.5,
      fusionMode: "weighted",
      l4Fallback: "auto",
      llmRerank: "auto",
      useBM25: true
    },
    dreaming: {
      scheduledMode,
      maxMemoryTextLines: 200,
      scheduledHour,
      ttlDays: 365
    },
    storage: {
      dataDir: DATA_DIR,
      archiveDir: ARCHIVE_DIR,
      memoryMdPath: MEMORY_MD_PATH,
      lockFilePath
    },
    llm: {
      provider: "openclaw",
      model: "agnes-2.0-flash",
      baseURL: "http://localhost:18789"
    }
  };
}

// 先加载 .env 再构建默认值：否则导出的 DEFAULT_CONFIG 与 loadConfig() 的结果不一致
reloadDotEnv();
export const DEFAULT_CONFIG: Config = buildDefaultConfig();

/**
 * 加载配置（支持从文件覆盖默认配置）
 */
export function loadConfig(): Config {
  reloadDotEnv();
  const baseConfig = buildDefaultConfig();
  const configPaths = [
    path.join(process.env.USERPROFILE || process.env.HOME || '', '.openclaw', 'memory-config.json'),
    path.join(__dirname, '..', '..', 'memory-config.json'),
  ];

  for (const configPath of configPaths) {
    if (fs.existsSync(configPath)) {
      try {
        const content = fs.readFileSync(configPath, 'utf-8');
        const userConfig = JSON.parse(content);
        const merged: any = deepMerge(baseConfig, userConfig);
        console.log(`[Config] 从文件加载配置: ${configPath}`);
        console.log(`[Config] Dreaming 配置: scheduledMode=${merged.dreaming.scheduledMode}, scheduledHour=${merged.dreaming.scheduledHour}`);
        return merged as Config;
      } catch (e) {
        console.warn(`[Config] 加载配置文件失败(${configPath}):, ${(e as Error).message}，使用默认配置`);
      }
    }
  }

  console.log(`[Config] 使用环境默认配置: scheduledMode=${baseConfig.dreaming.scheduledMode}, scheduledHour=${baseConfig.dreaming.scheduledHour}`);
  return baseConfig;
}

/**
 * 深度合并两个对象（userConfig 覆盖 DEFAULT_CONFIG）
 */
function deepMerge(target: any, source: any): any {
  if (source === null || source === undefined) return target;
  if (typeof source !== 'object' || Array.isArray(source)) return source;

  const result = { ...target };
  for (const key of Object.keys(source)) {
    if (typeof source[key] === 'object' && source[key] !== null && !Array.isArray(source[key])) {
      result[key] = deepMerge(target[key] || {}, source[key]);
    } else {
      result[key] = source[key];
    }
  }
  return result;
}

/**
 * 获取配置
 */
export function getConfig(): Config {
  return loadConfig();
}
