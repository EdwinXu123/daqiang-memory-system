/**
 * 重置做梦状态脚本
 * 1. 清除 L4 所有碎片的 dreamed 标记
 * 2. 清空 L2（refined_memory）
 * 3. 清空 L1（DREAM_MEMORY.md）
 */

import { MemorySystem } from '../src/system.js';
import * as fs from 'fs';
import * as path from 'path';

async function main() {
  console.log('=== 开始重置做梦状态 ===\n');
  
  const ms = new MemorySystem();
  await ms.init();
  
  // 1. 获取所有 L4 碎片
  console.log('Step 1: 获取所有 L4 碎片...');
  const allFragments = await ms.fragments.getAll();
  const total = allFragments.length;
  const dreamed = allFragments.filter(f => f.tags?.includes('dreamed') || f.dreamed === true).length;
  console.log(`  L4 总碎片: ${total}, 已做梦: ${dreamed}`);

  // 2. 重置 dreamed 标记
  if (dreamed > 0) {
    console.log(`\nStep 2: 重置 ${dreamed} 条碎片的 dreamed 标记...`);
    const allIds = allFragments.filter(f => f.tags?.includes('dreamed') || f.dreamed === true).map(f => f.id);
    await ms.fragments.resetDreamTags(allIds);
    console.log('  标记已清除');
  } else {
    console.log('\nStep 2: 没有已做梦的碎片，跳过');
  }

  // 3. 清空 L2（删除所有记忆）
  console.log('\nStep 3: 清空 L2（精选记忆）...');
  const memCount = await ms.memories.count();
  if (memCount > 0) {
    const allMemories = await ms.memories.getAll();
    await ms.memories.deleteBatch(allMemories.map(m => m.id));
    console.log(`  已删除 ${memCount} 条记忆`);
  } else {
    console.log('  L2 已为空');
  }

  // 4. 清空 L1（DREAM_MEMORY.md）
  console.log('\nStep 4: 清空 L1（DREAM_MEMORY.md）...');
  const l1Path = path.join(process.cwd(), 'DREAM_MEMORY.md');
  if (fs.existsSync(l1Path)) {
    const header = `# 🧠 热记忆存储 (Layer 1)\n\n**更新时间**: ${new Date().toLocaleString('zh-CN')}\n\n---\n\n_（已重置）_\n`;
    fs.writeFileSync(l1Path, header, 'utf-8');
    console.log('  DREAM_MEMORY.md 已清空');
  }

  // 5. 验证
  console.log('\nStep 5: 验证...');
  const afterFrags = await ms.fragments.getAll();
  const afterDreamed = afterFrags.filter(f => f.tags?.includes('dreamed') || f.dreamed === true).length;
  const afterMem = await ms.memories.count();
  
  console.log(`  L4 总碎片: ${afterFrags.length}`);
  console.log(`  L4 已做梦: ${afterDreamed}`);
  console.log(`  L2 记忆数: ${afterMem}`);
  
  if (afterDreamed === 0 && afterMem === 0) {
    console.log('\n✅ 重置成功！所有碎片已设为未做梦，L2/L1 已清空');
  } else {
    console.log('\n⚠️ 部分重置未完成');
  }
  
  await ms.close();
  process.exit(0);
}

main().catch(e => {
  console.error('重置失败:', e.message);
  process.exit(1);
});
