/**
 * 集成测试：ArchiveStore 180 天复审
 * 语义：到期只报告 + 续期，绝不删除；lastReferenced > demotedAt 记为「期间被取用过」。
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LanceDBClient } from "../../src/data/lancedb";
import { ArchiveStore } from "../../src/data/archive";

describe("ArchiveStore.reviewDueArchives - Integration", () => {
  const TEST_DB_PATH = path.join(os.tmpdir(), "test-archive-review-" + Date.now());
  let db: LanceDBClient;
  let store: ArchiveStore;

  beforeAll(async () => {
    fs.mkdirSync(TEST_DB_PATH, { recursive: true });
    db = new LanceDBClient({ dbPath: TEST_DB_PATH });
    await db.connect();
    await db.init();
    store = new ArchiveStore(db);
  });

  afterAll(async () => {
    await db.close();
    fs.rmSync(TEST_DB_PATH, { recursive: true, force: true });
  });

  it("到期只续期不删除，并统计被取用过的条数", async () => {
    const embedding = new Array(1024).fill(0).map((_, i) => (i + 1) / 1024);
    const a = await store.add({ content: "A", embedding, score: 5, reason: "capacity", originalScore: 5 });
    await store.add({ content: "B", embedding, score: 5, reason: "capacity", originalScore: 5 });

    // 模拟 A 在冷藏期间被检索命中（时间必须晚于 demotedAt）
    await new Promise(r => setTimeout(r, 5));
    await store.updateReferenceTime(a);

    const future = Date.now() + 181 * 24 * 60 * 60 * 1000;
    const res = await store.reviewDueArchives({ now: future });

    expect(res.due).toBe(2);
    expect(res.referenced).toBe(1);
    expect(res.renewed).toBe(2);

    // 一条都没删
    expect(await store.count()).toBe(2);

    // 续期到 future 之后
    const all = await store.getAll();
    expect(all.length).toBe(2);
    expect(all.every(x => x.nextReviewAt > future)).toBe(true);
  });

  it("未到期时不动作；dryRun 不写库", async () => {
    const now = Date.now();
    const before = await store.reviewDueArchives({ now });
    expect(before.due).toBe(0);

    const future = now + 400 * 24 * 60 * 60 * 1000;
    const dry = await store.reviewDueArchives({ now: future, dryRun: true });
    expect(dry.due).toBe(2);
    expect(dry.renewed).toBe(0);

    const all = await store.getAll();
    expect(all.every(x => x.nextReviewAt <= future)).toBe(true);
  });
});
