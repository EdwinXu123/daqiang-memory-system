import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CheckpointStore, DreamCheckpoint } from "../../src/data/checkpoint";

function newDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-test-"));
}

const sample = (): DreamCheckpoint => ({
  lastProcessedTimestamp: 1234567890,
  lastProcessedId: "frag-1",
  batchCount: 3,
  totalProcessed: 120,
  startedAt: 1000,
  updatedAt: 2000,
});

describe("CheckpointStore", () => {
  let dir: string;
  let store: CheckpointStore;

  beforeEach(() => {
    dir = newDir();
    store = new CheckpointStore(dir);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("没有文件时 load 返回 null", () => {
    expect(store.exists()).toBe(false);
    expect(store.load()).toBeNull();
  });

  it("save 后 load 能原样读回，save 返回 true", () => {
    const cp = sample();
    expect(store.save(cp)).toBe(true);
    expect(store.exists()).toBe(true);
    expect(store.load()).toEqual(cp);
  });

  it("JSON 坏掉时 load 返回 null 而不是抛错", () => {
    fs.writeFileSync(path.join(dir, ".dream_checkpoint"), "{not json", "utf-8");
    expect(store.load()).toBeNull();
  });

  it("形状不对（缺游标 / 游标不是数字）时 load 返回 null，避免 NaN 游标进查询", () => {
    const p = path.join(dir, ".dream_checkpoint");
    fs.writeFileSync(p, JSON.stringify({ batchCount: 1 }), "utf-8");
    expect(store.load()).toBeNull();

    fs.writeFileSync(p, JSON.stringify({ lastProcessedTimestamp: "abc" }), "utf-8");
    expect(store.load()).toBeNull();
  });

  it("字段缺失但游标有效时补默认值", () => {
    fs.writeFileSync(
      path.join(dir, ".dream_checkpoint"),
      JSON.stringify({ lastProcessedTimestamp: 42 }),
      "utf-8"
    );
    expect(store.load()).toEqual({
      lastProcessedTimestamp: 42,
      lastProcessedId: "",
      batchCount: 0,
      totalProcessed: 0,
      startedAt: 0,
      updatedAt: 0,
    });
  });

  it("写不进去时 save 返回 false（调用方要提示「中断会从头重跑」）", () => {
    // 让目标路径是个目录：rename 到目录上必然失败
    fs.mkdirSync(path.join(dir, ".dream_checkpoint"));
    expect(store.save(sample())).toBe(false);
  });

  it("clear 删除文件", () => {
    store.save(sample());
    store.clear();
    expect(store.exists()).toBe(false);
  });
});
