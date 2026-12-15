/**
 * 集成测试：FragmentStore.deleteByIds 只按精确 id 删除
 * 背景：清理记忆时曾用内容宽匹配（LIKE '%测试数据%'）误删 6 条无关记录。
 * 这个方法是 ov delete --with-sources 的底层，必须只删给定 id。
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LanceDBClient } from "../../src/data/lancedb";
import { FragmentStore } from "../../src/data/fragments";

describe("FragmentStore.deleteByIds - Integration", () => {
  const TEST_DB_PATH = path.join(os.tmpdir(), "test-fragments-delete-" + Date.now());
  let db: LanceDBClient;
  let store: FragmentStore;

  beforeAll(async () => {
    fs.mkdirSync(TEST_DB_PATH, { recursive: true });
    db = new LanceDBClient({ dbPath: TEST_DB_PATH });
    await db.connect();
    await db.init();
    store = new FragmentStore(db);
  });

  afterAll(async () => {
    await db.close();
    fs.rmSync(TEST_DB_PATH, { recursive: true, force: true });
  });

  it("只删指定 id，保留其它碎片", async () => {
    const id1 = await store.add({
      content: "目标碎片一：要删掉的测试内容",
      embedding: new Array(1024).fill(0.1),
      sessionId: "s1",
      from: "user",
      timestamp: Date.now(),
      tags: [],
    });
    const id2 = await store.add({
      content: "目标碎片二：也要删掉",
      embedding: new Array(1024).fill(0.1),
      sessionId: "s1",
      from: "user",
      timestamp: Date.now(),
      tags: [],
    });
    const keep = await store.add({
      content: "无辜碎片：内容里也含测试字样，但不在删除名单",
      embedding: new Array(1024).fill(0.1),
      sessionId: "s1",
      from: "assistant",
      timestamp: Date.now(),
      tags: [],
    });

    const deleted = await store.deleteByIds([id1, id2]);
    expect(deleted).toBe(2);

    expect(await store.getById(id1)).toBeNull();
    expect(await store.getById(id2)).toBeNull();
    expect(await store.getById(keep)).not.toBeNull();
  });

  it("空列表 / 不存在的 id 不报错，返回 0", async () => {
    expect(await store.deleteByIds([])).toBe(0);
    expect(await store.deleteByIds(["不存在的-id"])).toBe(0);
  });
});
