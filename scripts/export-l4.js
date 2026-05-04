const path = require("path");
const { getMemorySystem } = require(path.join(__dirname, "..", "dist", "index")); // 改为相对路径，避免机器相关绝对路径导致脚本不可移植
getMemorySystem().then(async(ms)=>{
  const count = await ms.fragments.count();
  console.log(`Layer4 总数: ${count}`);
  const frags = await ms.fragments.getRecent(100);
  frags.forEach((f,i) => {
    console.log(`\n--- 碎片${i+1} ---\n${f.content}\n来源: ${f.sessionId} | 时间: ${new Date(f.timestamp).toLocaleString('zh-CN')}`);
  });
}).catch(e=>console.error(e.message));
