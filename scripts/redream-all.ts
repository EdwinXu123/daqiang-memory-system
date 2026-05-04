/**
 * 重跑所有碎片的做梦脚本
 * 使用方式: npx ts-node scripts/redream-all.ts
 */

import { getMemorySystem } from "../src/index";

async function main() {
  console.log("=== 碎片重做梦脚本 ===\n");

  const ms = await getMemorySystem();

  // 查当前状态
  const undreamed = await ms.fragments.getUndreamedCount();
  const failed = await ms.fragments.getFailedCount();
  const total = await ms.fragments.count();
  const dreamed = total - undreamed - failed;

  console.log(`当前状态:`);
  console.log(`  总碎片: ${total}`);
  console.log(`  已做梦: ${dreamed}`);
  console.log(`  未做梦: ${undreamed}`);
  console.log(`  失败: ${failed}`);
  console.log(`  undreamed+failed: ${undreamed + failed}`);
  console.log();

  // 临时把阈值调到足够低，确保触发
  const originalThreshold = ms.config.dreaming.fragmentThreshold;
  const targetThreshold = Math.max(1, undreamed + failed - 1);
  console.log(`临时调整阈值: ${originalThreshold} → ${targetThreshold}`);
  ms.updateTriggerConfig({ fragmentThreshold: targetThreshold });

  // 触发 dream（强制，force=true 跳过 shouldTrigger）
  console.log("\n触发 dream (force=true)...\n");
  await ms.dream();

  // 恢复原阈值
  ms.updateTriggerConfig({ fragmentThreshold: originalThreshold });
  console.log(`\n恢复阈值: ${originalThreshold}`);

  console.log("\n=== 完成 ===");
  process.exit(0);
}

main().catch(e => {
  console.error("失败:", e.message);
  process.exit(1);
});
