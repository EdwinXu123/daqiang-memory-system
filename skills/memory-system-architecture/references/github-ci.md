# GitHub CI（daqiang-memory-system）

仓库远端：`git@github.com:EdwinXu123/daqiang-memory-system.git`（私有）。推送用 `scripts/commit.sh "说明"`（自动检查 + 提交 + push）。

## 工作流 `.github/workflows/ci.yml`

- runner：`ubuntu-latest` + Node 24
- 单步 `Run checks`：依次 `npm ci` → `npx tsc --noEmit` → `npm run build` → `CI=true npm test` → `node --check` hook 三个文件 → `python3 -m py_compile` 插件；全部输出 `tee ci.log`，结尾打 `=== ALL OK ===`
- 没有 npm publish（之前那份 init 模板的 publish 任务删了，别再加回来）
- `permissions: contents: write` 是给「推日志到 ci-logs 分支」用的

## 看不到 GitHub Actions 日志时怎么拿日志

仓库是私有的，没有 PAT/gh CLI，CI 日志从网页/API 都看不到。做法：workflow 里 `if: always()` 一步把 `ci.log` 推到孤儿分支 `ci-logs`（force 覆盖，只留一版）。本地：

```bash
cd ~/Project/memory-system
git fetch origin 'refs/heads/ci-logs:refs/remotes/origin/ci-logs' -f
git log -1 --format='%h %s %ci' origin/ci-logs        # "ci log run <run_id> (<sha7>)"
git show origin/ci-logs:ci.log | grep -E '=== ALL OK ===|Tests:|FAIL|npm error' | tail
git show origin/ci-logs:ci.log | sed -n '<行号附近>'    # 看具体失败用例
```

推完等 ~2 分钟再去 fetch；如果分支没更新说明 workflow 没跑到那一格（yaml 语法错误 / 权限问题，得回 GitHub 页面看）。

## 坑

- **`npm ci` ERESOLVE**：`package.json` 锁 `apache-arrow ^12.0.0`，而 `@lancedb/lancedb@0.10.0` 的 peer 要求 `>=13 <=17`。本地靠旧 node_modules 能跑，CI 上 `npm ci` 直接失败。修法：仓库根 `.npmrc` 写 `legacy-peer-deps=true`，别去动版本（12 是长年跑通的）。
- **测试时区假设**：`src/cron/scheduler.ts` 的 `getNextRunTime` 默认时区是 `Asia/Shanghai`，而 `tests/cron/scheduler.test.ts` 里有些用例用本地时区写法（`new Date("2026-01-01T10:00:00")` + `getDay()/getHours()` 断言）。本机 Mac 和东京 VPS 都是 UTC+8，全部通过；GitHub runner 是 UTC，于是 5 个用例挂。修法：用例用带偏移的绝对时刻（`+08:00` / `Date.parse(...)`）断言，**不要**为了省事在 CI 里设 `TZ=Asia/Shanghai`（那只是把问题藏起来）。改完用 `TZ=UTC`、`TZ=America/New_York`、`TZ=Asia/Shanghai` 三个时区各跑一遍 `npx jest tests/cron/scheduler.test.ts` 验证。
- **老 init 带的模板 CI**：`runs-on: windows-latest`、Node 18/20、`npm publish` —— 全是不适用的，别只改一半。
- 在 Linux 上复现 CI：本机没有 Docker，用东京 VPS（`ssh tencent-vps`，node：`/root/.nvm/versions/node/v24.19.0/bin`）跑 `git archive HEAD | gzip` 传过去 + `npm ci` 验证。
