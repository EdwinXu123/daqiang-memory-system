/**
 * 集成测试：语义查重不能只看向量（真实 LanceDB 表）。
 * 同一向量（相似度 1.0）下：不同日期的事实必须两条都存；换个说法的同一件事才合并。
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LanceDBClient } from "../../src/data/lancedb";
import { MemoryStore } from "../../src/data/memory-store";

describe("MemoryStore 语义查重 + 内容护栏 - Integration", () => {
  const TEST_DB_PATH = path.join(os.tmpdir(), "test-semantic-dedup-" + Date.now());
  let db: LanceDBClient;
  let store: MemoryStore;
  const EMB = new Array(1024).fill(0).map((_, i) => (i === 0 ? 1 : 0));

  beforeAll(async () => {
    fs.mkdirSync(TEST_DB_PATH, { recursive: true });
    db = new LanceDBClient({ dbPath: TEST_DB_PATH });
    await db.connect();
    await db.init();
    store = new MemoryStore(db);
  });

  afterAll(async () => {
    await db.close();
    fs.rmSync(TEST_DB_PATH, { recursive: true, force: true });
  });

  it("向量完全相同但日期不同 → 两条都保留", async () => {
    const a = await store.add({
      content: "2026/9/27 03:00 执行记忆系统做梦整理，运行 dist/cron-dream.js",
      embedding: EMB, score: 5,
    });
    const b = await store.add({
      content: "2026/9/30 03:00 执行记忆系统做梦整理，运行 dist/cron-dream.js",
      embedding: EMB, score: 5,
    });
    expect(b).not.toBe(a);
    expect(await store.getById(a)).not.toBeNull();
    expect(await store.getById(b)).not.toBeNull();
  });

  it("向量相同且同一件事换个说法 → 合并为已有那条", async () => {
    const a = await store.add({
      content: "2026/9/27 03:00 执行记忆系统做梦整理，运行 dist/cron-dream.js",
      embedding: EMB, score: 5,
    });
    const again = await store.add({
      content: "2026/9/27 03:00 执行记忆系统做梦整理，运行了 dist/cron-dream.js",
      embedding: EMB, score: 5,
    });
    expect(again).toBe(a);
  });

  it("向量相同但新内容有独有细节 → 两条都保留", async () => {
    const oldId = await store.add({
      content: "config.ts 中 appId 优先级错误导致抢 bot，需修改 appId、appSecret、encryptKey、verificationToken",
      embedding: EMB, score: 5,
    });
    const newId = await store.add({
      content: "config.ts 中 appId、appSecret、encryptKey、verificationToken 四个字段统一改为 fs_.xxx || process.env.FEISHU_XXX",
      embedding: EMB, score: 5,
    });
    expect(newId).not.toBe(oldId);
    expect(await store.getById(oldId)).not.toBeNull();
    expect(await store.getById(newId)).not.toBeNull();
  });
});
