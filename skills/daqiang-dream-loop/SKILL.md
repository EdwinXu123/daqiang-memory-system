---
name: daqiang-dream-loop
version: 1.0.0
author: 强子
license: MIT
description: 大强记忆系统 Dream Loop 运维：LaunchAgent 状态检查、手动触发、碎片诊断、常见问题排查。
tags: [memory, dream, launchagent, cron, daqiang]
related_skills: [memory-system-architecture]
---

# 大强 Dream Loop 运维指南

## When to Use

- 怀疑记忆被批量标「失效」（`refined_memory` 里 `invalidAt` 突增、突然查不到以前记得的事）
- Dream Loop 未按时执行（日志超过24小时无更新）
- 碎片累积过多（undreamed > 50）
- 需要手动触发 dream 整理
- LaunchAgent 加载失败排查

## 概述

Dream Loop 是记忆系统的核心组件，负责每日凌晨3点处理未做梦碎片，将其整合为精炼记忆。

## 核心组件

| 组件 | 路径 | 说明 |
|------|------|------|
| LaunchAgent | `~/Library/LaunchAgents/com.daqiang.memory-dream.plist` | 定时任务配置 |
| Dream 脚本 | `~/Project/memory-system/dist/cron-dream.js` | 实际执行逻辑 |
| Dream 日志 | `~/.openclaw/logs/memory-dream.log` | 运行日志（空=未执行） |
| 错误日志 | `~/.openclaw/logs/memory-dream.err.log` | 错误输出 |

## 状态检查

### 1. 检查 LaunchAgent 状态
```bash
launchctl list | grep daqiang
# 期望: 78 com.daqiang.memory-dream
# 如果显示 -: 表示未加载
```

### 2. 检查碎片状态
```bash
node -e "
const lancedb = require('/Users/edwin/Project/memory-system/node_modules/@lancedb/lancedb');
(async () => {
  const db = await lancedb.connect('/Users/edwin/Project/memory-system/data/raw_fragments_db.lance');
  const t = await db.openTable('raw_fragments');
  const all = await t.query().toArray();
  let dreamed=0, undreamed=0, failed=0, expired=0;
  all.forEach(r => { if(r.is_dreamed) dreamed++; else { undreamed++; if(r.is_failed) failed++; if(r.is_expired) expired++; } });
  console.log('Total:', all.length, 'Dreamed:', dreamed, 'Undreamed:', undreamed, '(其中 failed:', failed, 'expired:', expired, ')');
})();
"
```

只数 `is_dreamed` 会误导：Dream 的取数条件是 `is_dreamed=false AND is_failed=false AND is_expired=false AND dream_retry_after <= now`（`src/data/fragments.ts` 的 `getUndreamed`），所以「未做梦」里混着冷却中/永久失败/过期的碎片。跑完 dream 还剩一堆「未做梦」时，先把 `dream_attempts`、`dream_retry_after` 也打出来，分清是哪种再下结论。

### 3. 检查日志更新时间
```bash
ls -la ~/.openclaw/logs/memory-dream.log
# 如果超过24小时未更新，说明 Dream Loop 未执行
```

## 手动触发

```bash
cd ~/Project/memory-system && node dist/cron-dream.js
```

## 常见问题

### 问题1: LaunchAgent 加载失败

**症状**: `launchctl load` 报 `Input/output error`

**原因**: macOS LaunchAgents 权限问题

**解决**:
```bash
# 使用 bootstrap 替代 load（需要 root）
sudo launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.daqiang.memory-dream.plist
```

### 问题2: 碎片累积

**症状**: undreamed 碎片超过 50 条

**原因**: Dream Loop 中断超过一天

**解决**:
1. 检查日志: `tail -50 ~/.openclaw/logs/memory-dream.log`
2. 手动触发: `cd ~/Project/memory-system && node dist/cron-dream.js`
3. 修复 LaunchAgent: 见问题1

### 问题3: 日志为空

**症状**: `memory-dream.log` 存在但内容为空

**原因**: LaunchAgent 未成功加载或执行失败

**解决**:
```bash
# 检查 plist 是否存在
cat ~/Library/LaunchAgents/com.daqiang.memory-dream.plist

# 手动测试运行
cd ~/Project/memory-system && node dist/cron-dream.js 2>&1 | head -50
```

### 问题4: L2 记忆被批量标「失效」（supersede 误杀）

**症状**: `refined_memory` 里大量条目带 `invalidAt`，以前记得的事检索不到了。

**先分清**: 失效是软删除 —— 只打时间戳，不删数据，检索默认过滤它，可逆。不是「失败」，数据没丢。

**快速审计**:
```bash
cd ~/Project/memory-system && node ~/.hermes/skills/daqiang-dream-loop/scripts/l2-invalid-audit.js
```

**判定规则（按时间形态分）**:
- 同一分钟内几十条、每条间隔 ~0.1 秒 → 批量盖章（脚本或旧构建），基本是误杀
- 零星几条、间隔数秒以上 → LLM supersede 逐条判定，多为真取代
- supersede 有护栏：必须给出被推翻的属性 + 新旧值，单轮最多失效 5 条；一批超过 5 条 = 跑的是没有护栏的旧构建

**必查 dist 是否重编译**（源码修了但没 build，跑的还是旧逻辑）:
```bash
cd ~/Project/memory-system && ls -l dist/dreaming/consolidate.js src/dreaming/consolidate.ts
git log -S'maxInvalidations' --format='%h %ad %s' -- src/dreaming/consolidate.ts
```

**恢复**: 把 `invalidAt` 清空即可（`MemoryStore.markInvalid(id, null)`）。失效超过 7 天会被归档到 L3，要恢复趁早。

完整排查步骤与恢复方法: `references/supersede-invalidation-audit.md`

## L2 容量治理与 L3 归档

每轮做梦检查一次：L2 超过 `DREAM_L2_MAX_COUNT`（默认 2000）才开始往 L3 搬，每轮最多 `DREAM_L2_DEMOTE_BATCH`（默认 200）。

**永不搬走的**（`pruner.selectDemotions`）：
- 永久记忆（isPermanent）
- 分数 > 5
- 不满 30 天
- 90 天内被检索命中过
- 当轮近重复组的代表（向量 cos ≥ 0.92 且内容被代表条目覆盖才归并，代表留到下一轮再评估）

候选按「分数最低 → 最老」排序先搬；合并后仍超限则代表也继续搬。

**失效记忆走另一条**（Step 2.85）：`invalidAt` 满 `DREAM_INVALID_GRACE_DAYS`（默认 7）天后无条件归档到 L3（永久记忆除外），不看分数和召回。

**归档不是删除**：L3 仍在检索范围内；检索最终结果里出现 L3 条目会自动恢复回 L2（`system.ts` 的 `restoreFromLayer3`：保留原分数、跳过语义查重、成功后从 L3 删除、检索结束统一重建一次 L1）。

## 健康指标

| 指标 | 正常值 | 警告值 | 危险值 |
|------|--------|--------|--------|
| undreamed 碎片 | < 10 | 10-50 | > 50 |
| 日志更新时间 | < 24h | 24-48h | > 48h |
| LaunchAgent 状态 | 数字 (如 78) | - | 不存在 |

## Pitfalls

### LaunchAgent 权限问题
`launchctl load` 可能报 `Input/output error`，需用 `sudo launchctl bootstrap gui/$(id -u)` 替代。

### 碎片累积阈值
- undreamed < 10: 正常
- undreamed 10-50: 警告，检查日志
- undreamed > 50: 危险，Dream Loop 已中断超过一天

### 剩余的「未做梦」碎片：先分清「冷却中」和「永久失败」
失败碎片不再一次判死刑：`markFragmentFailed` 累加 `dream_attempts`，按 1、2、4、8 天指数冷却（`dream_retry_after`），第 5 次失败才置 `is_failed=true` 永久跳过。所以「未做梦」里有三种可能：冷却中（等就行，别当卡死）、永久失败（要救用 `FragmentStore.resetDreamTags(ids)`，会清零计数）、过期。参数可用 `DREAM_RETRY_MAX_ATTEMPTS` / `DREAM_RETRY_BASE_MINUTES` / `DREAM_RETRY_MAX_MINUTES` 调整。

### 说「代码里没有」之前，按行为词全库搜
只用自己猜的符号名（如 archiveStore、promote）grep 一遍就回复「不存在」，会漏掉真实实现（L3→L2 恢复实际叫 `restoreFromLayer3`）。下结论前用 restore/恢复/回迁 这类行为关键词搜全 `src/`，并打开调用点读一遍；窄 grep 不能当证据。

## 改代码与测试（memory-system 项目）

- **权威类型检查是 `npx tsc --noEmit -p tsconfig.json`**。测试文件的 LSP 诊断（`Cannot find name 'expect'/'describe'/'jest'`）是噪音：LSP 没套 tests 的 tsconfig，tsc 通过就是通过，别照着这些报错去「修」。
- 改完跑 `npx jest`（全量约 3 秒）+ `npm run build`，都绿了再动真库。
- `package.json` 的 jest 里配了 `coverageThreshold`：覆盖率倒退会直接失败。加了测试、实测数字上去了，就同步抬高阈值，别让它长期低于实际值。
- 测 DreamLoop 不要 mock 存储：构造函数支持注入，用临时目录的真 LanceDB（FragmentStore/MemoryStore/ArchiveStore）+ 假的 DreamingService 返回值，就能覆盖批次循环、cursor/checkpoint、失败不推进游标、冷却期这些主管线行为。
- `memoryStore.add()` 自己生成 id，不保留传入对象的 `id`；断言记忆是否落库要按 content 查，按传入 id 查必然查不到。
- LanceDB 的 `table.update({ values })` 序列化不支持 BigInt（`Unsupported value type: bigint`）：Int64 列更新传 number；arrow 插入路径仍然用 BigInt。详见 `references/lancedb-int64-bigint-pitfall.md`。

## 相关链接

- 完整故障排查（含案例记录）: `references/dream-loop-troubleshooting.md`
- 失效/误杀审计与恢复: `references/supersede-invalidation-audit.md`
- L2 失效审计脚本: `scripts/l2-invalid-audit.js`
- 记忆系统架构: `memory-system-architecture` skill
