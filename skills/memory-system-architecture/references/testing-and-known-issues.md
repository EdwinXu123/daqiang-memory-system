# memory-system 测试基线与已知问题

（2026-12-18 记录，40 套件 / 345 用例全绿时）

## 覆盖率基线

- jest 配置了 `collectCoverageFrom: ["src/**/*.ts"]`，覆盖率是「全量 src」的真实值，不是只统计被加载文件。
- 真实覆盖率：语句 73.4% / 分支 64.7% / 函数 71.0% / 行 75.8%（起点语句 37.5%）。
- `coverageThreshold` 现为 72/63/69/74，只防倒退；单文件跑 jest 因门槛报错属正常。
- 看数：`npx jest --coverage --coverageReporters=text-summary`；按文件用 `text`。
- 验收三关：`npx tsc --noEmit -p tsconfig.json` + `npx jest` + `npm run build`。

## 写测试的约定

- `tsconfig.json` include 只有 `src/**/*`、exclude 含 `tests`，所以 LSP 对测试文件报「Cannot find name describe/it/expect」是噪音，以 `npx jest` 实跑为准。
- 集成测试一律用临时库（`tests/helpers` 的 `makeTestDb`，或 mkdtemp + `new LanceDBClient({dbPath})` + connect + init），绝不碰 `~/Project/memory-system/data`。
- `tests/helpers/index.ts` 提供 `makeTestDb`、`unitEmbedding(idx)`、`makeMemory`、`makeFakeLLM`。
- 断言必须来自源码真实行为：测试挂了先核对是假设错还是代码 bug；假设错改测试，别改代码。

## 已确认但未修的 bug（测试已固定行为，修好后同步改断言）

1. **DataFusion 把未加引号的 camelCase 列名小写化**：`where("fragmentId = ...")`、`valuesSql: { usageCount: ... }` 报 `No field named fragmentid/usagecount`。受影响：`ResourceStore.getByType`、`SkillStore.incrementUsage`、`fragment-signals` 的 getters（异常被 catch 吞掉，永远返回 0/[]/默认值，静默失效）。
2. **`SkillStore.add` 在新库上报 Int64 错误**（`Need at least 8 bytes ... Int64`），`addBatch` 正常（显式写了 `BigInt(0)`/`null`）。
3. **tags/triggers 写入后读回为空**：LanceDB 返回的不是普通 JS 数组，`parseTags/parseTriggers` 的 `Array.isArray` 分支进不去、`JSON.parse` 又失败。
4. **新建 `archived_memory` 表 embedding 被推断成 `List<Float64>`**（建表用 dummyData 而非显式 schema），LanceDB 不认作向量列，`vectorSearch` 报 `No vector column found to match ... 1024`。真库 schema 尚未只读核查。
5. **小临时库上 LanceDB 原生 FTS 抛 `Cannot read empty range`**：涉及 FTS 的测试要么造足够数据，要么用假表驱动合并逻辑。
6. `parseMemoryEntries` 在 entries 含 `null` 时抛 TypeError。
7. `profile.upsert` 写库转义一次、`getByKey` 查询又转义一次，含单引号的 key/value 永远查不回来。
8. `memory-md.parseMarkdown` 把 `---` 收进正文，save→load 往返后尾部多一条分隔线。

## 覆盖率盲区（仍未测）

- 入口脚本：`src/cron-dream.ts`、`src/index.ts`（纯 re-export）。
- 数据层：`resource-store.ts`、`skill-store.ts` 只测了真实读写的基本面。
- 核心：`dreamloop.ts`、`fragments.ts`、`lancedb.ts` 的中段分支。
