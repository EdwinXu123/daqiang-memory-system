/**
 * 回归：已失效（invalidAt > 0）的记忆不能被当成查重依据。
 * 否则 add() 命中一条作废记忆时会返回它的 id，新事实被静默丢弃。
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LanceDBClient } from "../../src/data/lancedb";
import { MemoryStore } from "../../src/data/memory-store";

describe("MemoryStore 查重忽略已失效记忆 - Integration", () => {
  const TEST_DB_PATH = path.join(os.tmpdir(), "test-dedup-invalid-" + Date.now());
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

  it("旧记忆失效后，同样内容再写入会新建而不是返回旧 id", async () => {
    const oldId = await store.add({
      content: "2026/9/27 03:00 执行记忆系统做梦整理，运行 dist/cron-dream.js",
      embedding: EMB, score: 5,
    });
    await store.markInvalid(oldId, Date.now());

    const newId = await store.add({
      content: "2026/9/27 03:00 执行记忆系统做梦整理，运行 dist/cron-dream.js",
      embedding: EMB, score: 5,
    });
    expect(newId).not.toBe(oldId);
    expect(await store.getById(newId)).not.toBeNull();
  });
});
