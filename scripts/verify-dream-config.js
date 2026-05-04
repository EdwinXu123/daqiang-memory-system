// 运行方式: node scripts/verify-dream-config.js 6
// 每秒重新加载一次配置，用于验证 .env 中阈值热更新是否生效
const rounds = Number.parseInt(process.argv[2] || "5", 10);

for (let i = 0; i < rounds; i += 1) {
  // 每轮都重新 require，确保读取的是当前磁盘上的编译产物
  delete require.cache[require.resolve("../dist/config/index")];
  const { loadConfig } = require("../dist/config/index");
  const config = loadConfig();
  console.log(`[round=${i + 1}] mode=${config.dreaming.mode}, threshold=${config.dreaming.fragmentThreshold}, scheduledHour=${config.dreaming.scheduledHour}, scheduledEnabled=${config.dreaming.scheduledEnabled}`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
}
