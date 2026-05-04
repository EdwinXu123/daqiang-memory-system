const fs = require("fs");
const os = require("os");
const path = require("path");
const { Worker } = require("worker_threads");

const lockPath = path.join(os.tmpdir(), `dream-stress-${Date.now()}.lock`);
const workerCount = Number.parseInt(process.argv[2] || "30", 10);
const holdMs = Number.parseInt(process.argv[3] || "120", 10);

const workerScript = `
const { parentPort, workerData } = require("worker_threads");
const fs = require("fs");
const lockPath = workerData.lockPath;
const holdMs = workerData.holdMs;
let acquired = false;
const startedAt = Date.now();
try {
  const fd = fs.openSync(lockPath, "wx");
  fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  fs.closeSync(fd);
  acquired = true;
  setTimeout(() => {
    try { fs.unlinkSync(lockPath); } catch {}
    parentPort.postMessage({ acquired: true, startedAt, endedAt: Date.now() });
  }, holdMs);
} catch {
  parentPort.postMessage({ acquired: false, startedAt, endedAt: Date.now() });
}
`;

async function run() {
  if (fs.existsSync(lockPath)) {
    fs.unlinkSync(lockPath);
  }

  let success = 0;
  let failed = 0;
  const intervals = [];
  const workers = [];

  await Promise.all(
    Array.from({ length: workerCount }).map(
      () =>
        new Promise((resolve) => {
          const worker = new Worker(workerScript, {
            eval: true,
            workerData: { lockPath, holdMs }
          });
          workers.push(worker);
          worker.on("message", (msg) => {
            if (msg.acquired) {
              success += 1;
              intervals.push([msg.startedAt, msg.endedAt]);
            } else {
              failed += 1;
            }
            resolve();
          });
          worker.on("error", () => {
            failed += 1;
            resolve();
          });
        })
    )
  );

  // 计算最大重叠并发数；只要 <= 1 就说明互斥成立
  const points = [];
  for (const [start, end] of intervals) {
    points.push([start, +1]);
    points.push([end, -1]);
  }
  points.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let current = 0;
  let maxConcurrent = 0;
  for (const [, delta] of points) {
    current += delta;
    maxConcurrent = Math.max(maxConcurrent, current);
  }

  console.log(JSON.stringify({
    workerCount,
    holdMs,
    success,
    failed,
    maxConcurrent,
    expectation: "maxConcurrent 应为 1，表示严格互斥"
  }, null, 2));
}

run().catch((error) => {
  console.error("[stress-dream-lock] failed:", error);
  process.exit(1);
});
