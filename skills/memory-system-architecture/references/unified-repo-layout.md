# 统一仓库布局（核心库 + 两个消费端 + 三个 skill）

`~/Project/memory-system` 现在是**唯一**的 git 仓库，三块代码 + skill + 部署定义都在里面。
2026-12-22 完成合并（hook 用 `-s ours` + `read-tree --prefix` 子树合并，历史保留在仓库里）。

## 目录

| 仓库内路径 | 真实位置 | 接入方式 |
|---|---|---|
| `src/ bin/ scripts/ tests/` | 同左 | 核心库本体，路径没变 |
| `consumers/openclaw-hook/` | `~/.openclaw/workspace/hooks/save-fragment` | 该路径是指向仓库的**软链** |
| `consumers/hermes-plugin/` | `~/.hermes/plugins/daqiang` | 该路径是指向仓库的**软链**（Hermes 插件扫描 `iterdir()+is_dir()` 跟随软链） |
| `skills/memory-system-architecture/` | `~/.hermes/skills/memory-system-architecture` | 软链（Hermes `os.walk(followlinks=True)`，能用） |
| `skills/daqiang-dream-loop/` | `~/.hermes/skills/daqiang-dream-loop` | 软链（同上） |
| `skills/daqiang-memory-query/` | `~/.openclaw/agents/main/agent/workshop-skills/daqiang-memory-query` | **实体副本**，不是软链 |
| `ops/` | — | plist（`com.xu.memory-hook.plist`）+ OpenClaw cron 定义（`openclaw-cron-dream.json`，从 `~/.openclaw/state/openclaw.sqlite` 的 `cron_jobs` 导出） |

**OpenClaw 不跟随技能目录的软链**（实测：软链目录不会出现在 `openclaw skills list`，84 个里直接少掉）。
所以 `daqiang-memory-query` 在开放端是实体目录，`scripts/commit.sh` 提交前会把运行目录自动 rsync 回仓库（以运行目录为准）。
如果改了仓库里那份想推到 OpenClaw：`rsync -a --delete skills/daqiang-memory-query/ ~/.openclaw/agents/main/agent/workshop-skills/daqiang-memory-query/`，然后看 `openclaw skills list | grep daqiang`。

## 提交

```bash
cd ~/Project/memory-system
scripts/commit.sh "feat: 说明"
```
脚本干的事：同步 OpenClaw skill 副本 → `tsc --noEmit` → `node --check` hook 三个 js → `py_compile` 插件 → `git add -A` → 改了 `src/` 就顺手 `npm run build`（`dist/` 不入库但运行中读 dist）→ 提交 → 推送到 GitHub 仓库（失败只警告，本地提交不受影响）。

远端：`git@github.com:EdwinXu123/daqiang-memory-system.git`（已公开，见 references/github-ci.md 的规则集说明）。

首次推送用的 SSH key：`~/.ssh/github_memory`（公钥备注 `daqiang-memory@mac-mini`，已写进 `~/.ssh/config` 的 `Host github.com` 段，IdentitiesOnly）。

不入库：`data/`、`dist/`、`node_modules/`、`DREAM_MEMORY.md`、`.env*`、运行态（`hermes-seen/`、`logs/`、`last_processed_timestamp.json`）、`*.bak*`、`__pycache__/`。

## 迁移时的备份

`~/archive/20261222-memory-git/`：memory-system.tgz、save-fragment.tgz + .bundle、hermes-plugin.tgz、skills.tgz、old-save-fragment/、old-hermes-plugin/。
仓库里有 tag `backup-pre-consumers`（合并前状态）。

## 坑

- `~/.hermes/hermes-agent` 是另一个仓库，Hermes 升级可能重写 `~/.hermes/plugins/` 目录，升级后 `ls -la ~/.hermes/plugins/daqiang` 确认还是软链。
- 插件目录里的 `.install-metadata.json` 在 `~/.hermes/plugins/` 上层（不在插件目录内），软链后 `hermes plugins remove daqiang` 可能把软链当成空目录删，先 `ls -la` 看清楚。
- 用户级 LaunchAgent 里写的是 `~/.openclaw/workspace/hooks/save-fragment/handler.js`，经软链照常工作（实测 kickstart 后 SQLite 轮询正常启动）。
