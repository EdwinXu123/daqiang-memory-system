# 测试与覆盖率（memory-system）

## 跑法

- `npx tsc --noEmit -p tsconfig.json` 是唯一权威的类型检查。编辑器/LSP 对 `tests/**` 报 `Cannot find name 'describe'/'expect'` 是假错：测试不在 tsconfig 的 include 里，jest 全局类型没加载。不要为此改 tsconfig、不要装类型包。
- `npx jest` 全量约 3 秒；`npx jest <路径>` 单跑。
- 提交前三关全绿：`tsc --noEmit` + `npx jest` + `npm run build`。改完必须 build，否则后续跑的还是旧 dist。

## 覆盖率：默认数字是虚的

- jest 默认只统计被测试 import 过的文件，从没加载的源码根本不进分母。判断真实覆盖率必须：
  ```bash
  npx jest --coverage --collectCoverageFrom='src/**/*.ts'
  ```
- 实测两口径差 17 个点：默认口径约 54%，全量口径约 37%（17 个文件 0%，包括 system.ts、profile.ts、event-store.ts、memory-md.ts、fragment-signals.ts 等）。报覆盖率数字前先确认口径。
- 覆盖率门槛配在 `package.json` 的 `jest.coverageThreshold`，只在跑 `--coverage` 时生效。配完要验证它真会拦：拿单个测试文件加 `--coverage` 跑，应当报 `"global" coverage threshold ... not met`。
- 门槛按真实基线设、随阶段上调。不追 100%：优先「错了会丢数据 / 会静默失效」的路径——写入、删除、表迁移、做梦状态机、检索分支、失败重试。CLI 帮助文本、纯 console 输出不测。

## 现有测试的组织

- 集成测试统一模式：`fs.mkdtempSync` 临时目录 → `new LanceDBClient({ dbPath }).connect()` + `init()` → 建 store → 用完 `db.close()` + `fs.rmSync`。新测试照抄，绝不连真库。
- LLM 要么用本地假 HTTP server（见 `tests/dreaming/llm-truncation.test.ts`），要么在服务层注入假对象。
- DreamLoop 端到端配方：真 LanceDB 的 FragmentStore / MemoryStore / ArchiveStore + 假 DreamingService（`consolidate` 返回 Memory[]、`resolveSuperseded` 返回 []）+ 假 signalStore（`getSignalStatsBatch` 返回空 Map），config 用 `scheduledMode: 'off'`、`batchIntervalMs: 0`，然后 `run(true)` 强制执行。断言碎片 `isDreamed`、L2 内容、checkpoint 文件是否清掉。
- 不要断言 memory id：`memoryStore.add()` 自己生成 id，传入 Memory 对象的 id 不保留；按 content 断言。

## 写测试时容易错的假设（被真实行为打脸过）

- **排序**：MMR 的相关性优先用 `combinedScore`（向量+关键词融合分），不是 cosine。测试里「查询向量和它相同就一定排第一」是错的。
- **minScore**：默认 0.5 会卡掉向量分低的 L2 结果，而 L4 兜底完全不经过阈值。同一个 id 可能出现「L2 那条被过滤、L4 副本留下」。断言前先想清楚命中的是哪一层。
- **失败先分清是假设错还是代码错**：测试红了先按真实行为推一遍；确认不是 bug 后，测试应该锁住真实行为，而不是把代码改成符合你的假设。

## 覆盖率之外

- 测试通过 ≠ 功能正确：默认值、进程级行为、Arrow 类型这些 jest 盖不到，真实 CLI 各跑一条（`node bin/ov.js stats` / `search`）才算验证。
