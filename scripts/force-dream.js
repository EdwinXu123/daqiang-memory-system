const { getMemorySystem } = require('../dist');
const path = require('path');

(async () => {
  // 先删 checkpoint 文件
  const cpFile = path.join(__dirname, '..', 'data', '.dream_checkpoint');
  try { require('fs').unlinkSync(cpFile); console.log('删checkpoint:', cpFile); } catch(e) {}
  
  const ms = await getMemorySystem();
  
  // 强制从 timestamp=0 开始处理，忽略 checkpoint
  const result = await ms.dreamLoop.run(true, 0);
  
  console.log('Dream 结果:', JSON.stringify(result));
  await ms.close();
})().catch(e => { console.error('Error:', e.message, e.stack); process.exit(1); });
