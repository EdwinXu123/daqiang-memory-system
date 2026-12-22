/**
 * 集成测试公共工具：临时 LanceDB 库 + 常用对象工厂。
 * 每个集成测试都重复「mkdtemp + connect + init + 三个 store + 清理」，统一放这里。
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LanceDBClient } from "../../src/data/lancedb";
import { FragmentStore } from "../../src/data/fragments";
import { MemoryStore } from "../../src/data/memory-store";
import { ArchiveStore } from "../../src/data/archive";
import type { Memory } from "../../src/data/memory";

export interface TestDb {
  dir: string;
  db: LanceDBClient;
  fragments: FragmentStore;
  memories: MemoryStore;
  archive: ArchiveStore;
  cleanup(): Promise<void>;
}

export async function makeTestDb(): Promise<TestDb> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-test-"));
  fs.mkdirSync(path.join(dir, "db"), { recursive: true });
  const db = new LanceDBClient({ dbPath: path.join(dir, "db") });
  await db.connect();
  await db.init();
  return {
    dir,
    db,
    fragments: new FragmentStore(db),
    memories: new MemoryStore(db),
    archive: new ArchiveStore(db),
    async cleanup() {
      await db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 1024 维单位向量：第 idx 个分量为 1（不同 idx 之间互相正交） */
export function unitEmbedding(idx = 0, dim = 1024): number[] {
  const v = new Array(dim).fill(0);
  v[idx % dim] = 1;
  return v;
}

/** 记忆对象工厂，只填必须字段，其余按需覆盖 */
export function makeMemory(id: string, content: string, overrides: Partial<Memory> = {}): Memory {
  return {
    id,
    content,
    embedding: unitEmbedding(0),
    score: 5,
    tags: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sourceFragments: [],
    ...overrides,
  };
}

/** 可编程假 LLM：按顺序返回预设回复，用完后可设置默认值 */
export function makeFakeLLM(replies: string[] = [], fallback = "{}") {
  const calls: string[] = [];
  const llm = {
    complete: jest.fn(async (prompt: string) => {
      calls.push(prompt);
      return replies.length > 0 ? replies.shift()! : fallback;
    }),
    calls,
  };
  return llm;
}
