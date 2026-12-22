/**
 * 集成测试：MemoryStore.update 只更新标量列
 * 背景：原来把整个 memory 对象塞进 values，Float32Array(embedding) 和数组列会直接抛错；
 * 改成 valuesSql 后要确认：标量列真的写进去了，embedding/tags 没被清掉。
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LanceDBClient } from "../../src/data/lancedb";
import { MemoryStore } from "../../src/data/memory-store";

describe("MemoryStore.update - Integration", () => {
  const TEST_DB_PATH = path.join(os.tmpdir(), "test-memory-update-" + Date.now());
  let db: LanceDBClient;
  let store: MemoryStore;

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

  it("更新标量列，保留 embedding 和 tags", async () => {
    const embedding = new Array(1024).fill(0).map((_, i) => (i + 1) / 1024);
    const id = await store.add({
      content: "原始内容",
      embedding,
      score: 3,
      tags: ["keep-me"],
      type: "memory",
    });

    const before = await store.getById(id);
    expect(before).not.toBeNull();

    const updated = {
      ...before!,
      content: "修改后的内容",
      score: 9,
      isPermanent: true,
      invalidAt: 1234,
    };
    await store.update(updated);

    const after = await store.getById(id);
    expect(after).not.toBeNull();
    expect(after!.content).toBe("修改后的内容");
    expect(after!.score).toBe(9);
    expect(after!.isPermanent).toBe(true);
    expect(after!.invalidAt).toBe(1234);
    // 没被 update 覆盖掉的列
    expect(after!.tags).toEqual(["keep-me"]);
    expect(after!.embedding).toHaveLength(1024);
    expect(Math.abs(after!.embedding[0] - embedding[0])).toBeLessThan(1e-6);
  });
});
