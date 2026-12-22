/**
 * 集成测试：失败重试（失败次数 + 冷却期）
 * 背景：旧行为是 markFailed 一次就 is_failed=true，getUndreamed 永远排除 → 偶发失败（限流/断网）
 * 也变成永久跳过。现在改为指数冷却重试，达到上限才永久作废。
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LanceDBClient } from "../../src/data/lancedb";
import { FragmentStore } from "../../src/data/fragments";

describe("FragmentStore 失败重试 - Integration", () => {
  const TEST_DB_PATH = path.join(os.tmpdir(), "test-fragments-retry-" + Date.now());
  let db: LanceDBClient;
  let store: FragmentStore;

  const addFrag = (content: string) => store.add({
    content,
    embedding: new Array(1024).fill(0.1),
    sessionId: "s1",
    from: "user",
    timestamp: Date.now(),
    tags: [],
  });

  beforeAll(async () => {
    fs.mkdirSync(TEST_DB_PATH, { recursive: true });
    db = new LanceDBClient({ dbPath: TEST_DB_PATH });
    await db.connect();
    await db.init();
    store = new FragmentStore(db);
  });

  afterAll(async () => {
    delete process.env.DREAM_RETRY_MAX_ATTEMPTS;
    await db.close();
    fs.rmSync(TEST_DB_PATH, { recursive: true, force: true });
  });

  it("首次失败：计数+1、进冷却期、不永久作废、暂时不被取到", async () => {
    delete process.env.DREAM_RETRY_MAX_ATTEMPTS;
    const id = await addFrag("失败一次应该还能重试");
    await store.markFailed([id]);

    const f = await store.getById(id);
    expect(f!.isFailed).toBe(false);
    expect(f!.dreamAttempts).toBe(1);
    // 默认首次冷却 1 天（1440 分钟）
    const delayMs = f!.dreamRetryAfter - Date.now();
    expect(delayMs).toBeGreaterThan(23 * 3600 * 1000);
    expect(delayMs).toBeLessThan(25 * 3600 * 1000);

    const undreamed = await store.getUndreamed(10);
    expect(undreamed.map(x => x.id)).not.toContain(id);
  });

  it("冷却期过后重新被取到；成功一次计数清零", async () => {
    const id = await addFrag("冷却期过了就能再试");
    await store.markFailed([id]);

    // 模拟冷却期已过（直接把 retry_after 拨回过去）
    const table: any = await db.getFragmentsTable();
    await table.update({ where: `id = '${id}'`, values: { dream_retry_after: 0 } });

    const undreamed = await store.getUndreamed(10);
    expect(undreamed.map(x => x.id)).toContain(id);

    await store.markDreamed([id]);
    const f = await store.getById(id);
    expect(f!.dreamAttempts).toBe(0);
    expect(f!.dreamRetryAfter).toBe(0);
  });

  it("连续失败到上限才永久作废", async () => {
    process.env.DREAM_RETRY_MAX_ATTEMPTS = "2";
    const id = await addFrag("连续失败两次就作废");
    await store.markFailed([id]);
    await store.markFailed([id]);

    const f = await store.getById(id);
    expect(f!.isFailed).toBe(true);
    expect(f!.dreamAttempts).toBe(2);
  });

  it("resetDreamTags 能把永久作废的捞回来", async () => {
    process.env.DREAM_RETRY_MAX_ATTEMPTS = "1";
    const id = await addFrag("手动重置后复活");
    await store.markFailed([id]);
    expect((await store.getById(id))!.isFailed).toBe(true);

    await store.resetDreamTags([id]);
    const f = await store.getById(id);
    expect(f!.isFailed).toBe(false);
    expect(f!.dreamAttempts).toBe(0);
    expect(f!.dreamRetryAfter).toBe(0);
  });
});
