import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { runMonthlyOptimize, OPTIMIZE_TABLES } from "../../src/maintenance/optimize";

/** 造一个假 LanceDBClient：每张表可配置行为 */
function makeFakeDb(behavior: {
  rows?: Record<string, number>;
  optimize?: (name: string) => void;
}) {
  const rows = behavior.rows || {};
  return {
    openTable: jest.fn(async (name: string) => {
      if (behavior.optimize) behavior.optimize(name);
      return {
        countRows: async () => rows[name] ?? 0,
        optimize: async () => {
          if (behavior.optimize) behavior.optimize(name);
        },
      };
    }),
  } as any;
}

describe("runMonthlyOptimize", () => {
  let dir: string;
  let marker: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "opt-"));
    marker = path.join(dir, ".last_optimize");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("首次运行（无 marker）会跑全部表并写 marker", async () => {
    const db = makeFakeDb({});
    const r = await runMonthlyOptimize(db, marker);
    expect(r.ran).toBe(true);
    expect(r.tables).toHaveLength(OPTIMIZE_TABLES.length);
    expect(r.tables.every(t => t.ok)).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
    expect(db.openTable).toHaveBeenCalledTimes(OPTIMIZE_TABLES.length);
  });

  it("距上次不足间隔时跳过，不动数据库", async () => {
    fs.writeFileSync(marker, String(Date.now()));
    const db = makeFakeDb({});
    const r = await runMonthlyOptimize(db, marker);
    expect(r.ran).toBe(false);
    expect(r.skippedReason).toMatch(/< 28 天/);
    expect(db.openTable).not.toHaveBeenCalled();
  });

  it("marker 过期则照常跑", async () => {
    fs.writeFileSync(marker, String(Date.now() - 30 * 86400000));
    const r = await runMonthlyOptimize(makeFakeDb({}), marker);
    expect(r.ran).toBe(true);
  });

  it("marker 内容坏了当作需要跑", async () => {
    fs.writeFileSync(marker, "not-a-number");
    const r = await runMonthlyOptimize(makeFakeDb({}), marker);
    expect(r.ran).toBe(true);
  });

  it("force 忽略间隔", async () => {
    fs.writeFileSync(marker, String(Date.now()));
    const r = await runMonthlyOptimize(makeFakeDb({}), marker, { force: true });
    expect(r.ran).toBe(true);
  });

  it("空表报 empty range 视为成功", async () => {
    const db = makeFakeDb({
      optimize: () => {},
    });
    // 模拟 optimize 在空表上抛错
    (db.openTable as jest.Mock).mockImplementation(async () => ({
      countRows: async () => 0,
      optimize: async () => { throw new Error("Cannot read empty range"); },
    }));
    const r = await runMonthlyOptimize(db, marker);
    expect(r.tables.every(t => t.ok)).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("其它错误记为失败，且不更新 marker（下次重试）", async () => {
    const db = makeFakeDb({});
    (db.openTable as jest.Mock).mockImplementation(async () => ({
      countRows: async () => 5,
      optimize: async () => { throw new Error("disk full"); },
    }));
    const r = await runMonthlyOptimize(db, marker);
    expect(r.ran).toBe(true);
    expect(r.tables.every(t => !t.ok && t.error === "disk full")).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("行数变化记为失败且不更新 marker（等下次重试）", async () => {
    const db = makeFakeDb({});
    (db.openTable as jest.Mock).mockImplementation(async () => {
      let count = 10;
      return {
        countRows: async () => count,
        optimize: async () => { count = 8; }, // 每张表都少了 2 行
      };
    });
    const r = await runMonthlyOptimize(db, marker);
    expect(r.tables.every(t => !t.ok && t.rowsBefore === 10 && t.rowsAfter === 8)).toBe(true);
    // 实现里 !ok 就算 hard failure（行数不一致也算），所以不写 marker
    expect(fs.existsSync(marker)).toBe(false);
  });
});
