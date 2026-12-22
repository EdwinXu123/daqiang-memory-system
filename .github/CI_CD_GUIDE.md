# CI 说明

工作流：`.github/workflows/ci.yml`（name: `CI`）

触发：push 到 `main`、对 `main` 的 pull request

跑在 `ubuntu-latest` + Node 24（和本机 24.x 一致），步骤：

1. `npm ci` 安装依赖（仓库根 `.npmrc` 里 `legacy-peer-deps=true`，因为锁定的 apache-arrow 12 与 `@lancedb/lancedb@0.10` 的 peer 范围 13–17 冲突）
2. `npx tsc --noEmit` 类型检查
3. `npm run build` 编译
4. `npm test`（jest，49 套 / 456 个用例）
5. `node --check` 语法检查 `consumers/openclaw-hook/*.js|*.mjs`
6. `python3 -m py_compile consumers/hermes-plugin/__init__.py`

不发布任何东西（没有 npm publish）。本地等价命令：

```bash
npm ci && npx tsc --noEmit && npm run build && npm test
```

注：数据目录 `data/`、`dist/`、`node_modules`、`.env*`、`DREAM_MEMORY.md` 不入库，CI 里也不存在。
