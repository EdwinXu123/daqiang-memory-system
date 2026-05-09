/**
 * 修复版配置 - 使用绝对路径
 */

import { Config, loadConfig } from "./index";
import * as path from "path";

/**
 * 获取项目根目录
 */
function getProjectRoot(): string {
  // 从当前文件位置向上找 package.json
  let current = __dirname;
  while (current !== path.parse(current).root) {
    if (require('fs').existsSync(path.join(current, 'package.json'))) {
      return current;
    }
    current = path.dirname(current);
  }
  return process.cwd();
}

/**
 * 加载修复版配置（使用绝对路径）
 */
export function loadFixedConfig(): Config {
  const projectRoot = getProjectRoot();
  const runtimeConfig = loadConfig(); // 统一走 loadConfig，避免子进程绕过 .env / memory-config.json 配置链路
  
  const fixedConfig: Config = {
    ...runtimeConfig,
    storage: {
      dataDir: path.join(projectRoot, "data", "raw_fragments_db.lance"),
      archiveDir: path.join(projectRoot, "archive"),
      memoryMdPath: path.join(projectRoot, "DREAM_MEMORY.md"),
      lockFilePath: path.join(projectRoot, "data", ".dream_process.lock")
    }
  };
  
  console.log(`[FixedConfig] 项目根目录: ${projectRoot}`);
  console.log(`[FixedConfig] dataDir: ${fixedConfig.storage.dataDir}`);
  console.log(`[FixedConfig] Dreaming 配置: scheduledMode=${fixedConfig.dreaming.scheduledMode}, scheduledHour=${fixedConfig.dreaming.scheduledHour}`); // 子进程打印最终阈值，便于核对500是否生效
  
  return fixedConfig;
}

/**
 * 获取修复版配置
 */
export function getFixedConfig(): Config {
  return loadFixedConfig();
}
