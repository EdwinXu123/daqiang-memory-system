# 参与贡献（CONTRIBUTING）

欢迎提 issue / PR。这个仓库的 `main` 开了分支保护：所有改动走 PR，必须过 CI 的 `check`（GitHub Actions）才能合并。

## 环境要求

- **Node 24**（项目用到内置 `node:sqlite`、`zlib.zstdDecompressSync`；Node 22 跑不了）
- npm（仓库根 `.npmrc` 已设 `legacy-peer-deps=true`，别删）

## 本地跑起来

```bash
git clone git@github.com:EdwinXu123/daqiang-memory-system.git
cd daqiang-memory-system
npm ci
npm run build        # tsc → dist/
npm test             # jest，当前 49 套 / 456 用例
```

提交前建议把 CI 的检查在本地跑一遍（和 `.github/workflows/ci.yml` 一致）：

```bash
npm ci && npx tsc --noEmit && npm run build && CI=true npm test
for f in consumers/openclaw-hook/*.js consumers/openclaw-hook/*.mjs; do node --check "$f"; done
python3 -m py_compile consumers/hermes-plugin/__init__.py
```

## PR 流程

1. Fork 本仓库，从 `main` 切一个分支（如 `fix/xxx`、`feat/xxx`）
2. 改代码，**带上对应测试**（src 里改了逻辑，`tests/` 里补用例）
3. `git push` 到你的 fork，开 PR 指向本仓库 `main`
4. 等 CI 的 `check` 通过；维护者 review 后合并

> 维护者本机用 `scripts/commit.sh "说明"` 提交（自动检查 + 提交 + 推到 main，靠 admin 例外通道绕过分支保护）。外部贡献者用普通 `git` 即可，不用这个脚本。

## 代码约定

- 语言：TypeScript（`src/`），测试用 Jest（`tests/` 镜像 `src/` 的目录结构）
- 测试**不要依赖宿主机时区**：涉及时间/调度的断言用带偏移的绝对时刻（`+08:00` / `Date.parse(...)`），CI 是 UTC，本机可能是 UTC+8
- 版本别乱动：`apache-arrow@^12` 与 `@lancedb/lancedb@0.10` 的 peer 声明有冲突，靠 `.npmrc` 的 `legacy-peer-deps=true` 解决，升级前先确认兼容
- 检索/做梦逻辑的改动，说明里写清楚「改前 vs 改后」行为差异
- 不做无关的格式化大改（review 会累）

## 不要提交的东西

- `data/`、`DREAM_MEMORY.md`、`.env*`、`dist/`、`node_modules/`、`coverage/` —— 都在 `.gitignore` 里，别硬加
- 任何真实凭据、个人路径（`/Users/xxx`）、飞书 open_id、真实人名 —— 用占位符或环境变量

## 提交信息

建议 `type: 简述`（`fix:` / `feat:` / `docs:` / `test:` / `chore:`），正文说清动机和影响。
