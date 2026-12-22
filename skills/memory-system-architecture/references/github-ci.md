# GitHub 仓库 / CI（daqiang-memory-system）

远端：`git@github.com:EdwinXu123/daqiang-memory-system.git` —— **已公开**（2026-12-22）。推送用 `scripts/commit.sh "说明"`（自动检查 + 提交 + push）。

## 凭据与权限

- SSH：`~/.ssh/github_memory`（推代码）
- API token：`~/.config/github-pat/daqiang-memory-system.token`（fine-grained PAT，只给这个仓库）权限：Contents / Pull requests / Workflows / Administration = RW。**没有** Checks / Actions 的读权限：`/check-runs`、`/actions/runs` 用它会 403；仓库公开后这两类用无认证 curl 就能读。
- 规则集 `protect-main`（id `30187778`，作用 default branch）：禁删除、禁强推、必须走 PR（0 个 approval）、必须过 status check `check`（integration 15368 = GitHub Actions）；**bypass_actors = RepositoryRole admin, always** —— 所以大哥/admin 直接 push main（即 commit.sh）仍可用；外人只能提 PR。

推进 main 的合法路径：① admin 直推（commit.sh）；② 别人 fork→PR→CI 绿→合并（`POST /repos/EdwinXu123/daqiang-memory-system/pulls/<n>/merge` 带 token，或 admin 在网页点）。

改规则集：`PUT /repos/EdwinXu123/daqiang-memory-system/rulesets/30187778`（PUT 是整体替换，要带全 name/target/enforcement/conditions/rules/bypass_actors；PATCH 会 404）。schema 查 https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.json （14MB，grep `repository-rule-required-status-checks`）。踩过的坑：`required_status_checks` 参数名是 `strict_required_status_checks_policy`（不是 strict），每项只要 `{"context":"check"}`；`pull_request` 参数必须带齐 5 个布尔/整数字段（含 `require_code_owner_review`）。免费版私有仓库不能建 ruleset（403 Upgrade to GitHub Pro or make public）。

## 工作流 `.github/workflows/ci.yml`

- runner：`ubuntu-latest` + Node 24
- 单步 `Run checks`：依次 `npm ci` → `npx tsc --noEmit` → `npm run build` → `CI=true npm test` → `node --check` hook 三个文件 → `python3 -m py_compile` 插件；全部输出 `tee ci.log`，结尾打 `=== ALL OK ===`
- 没有 npm publish（之前那份 init 模板的 publish 任务删了，别再加回来）
- `permissions: contents: write` 只给「push 事件时把日志推到 ci-logs 分支」用（`if: always() && github.event_name == 'push'`；fork PR 只有只读 token，推不了）

## 拿 CI 日志

方式一（通用）：workflow 把 `ci.log` 推到孤儿分支 `ci-logs`（force 覆盖只留一版）：

```bash
cd ~/Project/memory-system
git fetch origin 'refs/heads/ci-logs:refs/remotes/origin/ci-logs' -f
git log -1 --format='%h %s %ci' origin/ci-logs        # "ci log run <run_id> (<sha7>)"
git show origin/ci-logs:ci.log | grep -E '=== ALL OK ===|Tests:|FAIL|npm error' | tail
git show origin/ci-logs:ci.log | sed -n '<行号附近>'    # 看具体失败用例
```

推完等 ~2 分钟再去 fetch；分支没更新说明 workflow 没跑到那一格（yaml 语法 / 权限问题）。

方式二（仓库公开后）：无认证直接查 API，比如
`curl -s https://api.github.com/repos/EdwinXu123/daqiang-memory-system/commits/main/check-runs` 看 `conclusion`；
PR 的 checks：`/repos/.../commits/<sha>/check-runs`。

## 坑

- **`npm ci` ERESOLVE**：`package.json` 锁 `apache-arrow ^12.0.0`，而 `@lancedb/lancedb@0.10.0` 的 peer 要求 `>=13 <=17`。本地靠旧 node_modules 能跑，CI 上 `npm ci` 直接失败。修法：仓库根 `.npmrc` 写 `legacy-peer-deps=true`，别去动版本（12 是长年跑通的）。
- **测试时区假设**：`src/cron/scheduler.ts` 的 `getNextRunTime` 默认时区是 `Asia/Shanghai`，而 `tests/cron/scheduler.test.ts` 里有些用例用本地时区写法（`new Date("2026-01-01T10:00:00")` + `getDay()/getHours()` 断言）。本机 Mac 和东京 VPS 都是 UTC+8，全部通过；GitHub runner 是 UTC，于是 5 个用例挂。修法：用例用带偏移的绝对时刻（`+08:00` / `Date.parse(...)`）断言，**不要**为了省事在 CI 里设 `TZ=Asia/Shanghai`（那只是把问题藏起来）。改完用 `TZ=UTC`、`TZ=America/New_York`、`TZ=Asia/Shanghai` 三个时区各跑一遍 `npx jest tests/cron/scheduler.test.ts` 验证。
- **老 init 带的模板 CI**：`runs-on: windows-latest`、Node 18/20、`npm publish` —— 全是不适用的，别只改一半。
- 在 Linux 上复现 CI：本机没有 Docker，用东京 VPS（`ssh tencent-vps`，node：`/root/.nvm/versions/node/v24.19.0/bin`）跑 `git archive HEAD | gzip` 传过去 + `npm ci` 验证。
- 仓库公开前做过脱敏（见 `unified-repo-layout.md` 的提交记录 `1b215dc`）：路径改 homedir/env、open_id 和说话人前缀改可配置、ops 改占位符模板。以后往仓库里加东西前先 `git grep -E 'ou_|/Users/|真实人名'` 扫一遍。
