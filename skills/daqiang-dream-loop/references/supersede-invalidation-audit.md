# Supersede 误杀审计与恢复

## 概念

- `invalidAt`（失效）是软删除：只在 L2 行上写一个时间戳，数据不删，检索默认过滤，可清空恢复。
- 谁写这个字段：dream 的 supersede 环节（新记忆推翻旧记忆时把旧的标失效），是代码里唯一的写入者。
- 设计本意是对的：防止矛盾的新旧两条同时被召回。

## 一次误杀的形态

- 同一分钟几十条被盖章，每条间隔约 0.1 秒 —— 这是写库循环的速度，不是 LLM 逐条判定的速度。
- 被盖章的条目里有重复件、有不相干的垃圾、也有唯一真事实（出差、部署信息这类）。
- 原因通常是旧构建没有护栏：相似度配对后模型随口一句 superseded 就盖章，不要求给出属性/新旧值，也没有单轮上限。

## 排查步骤

1. 跑审计脚本：
   ```bash
   cd ~/Project/memory-system && node ~/.hermes/skills/daqiang-dream-loop/scripts/l2-invalid-audit.js
   ```
   看聚簇：某分钟几十条 = 批量；零星几条 = 逐条判定。
2. 对照当天的 dream 事件：`data/dream_events_YYYYMMDD.csv`，找那个时间点有没有一轮做梦。
3. 查护栏是否在源码里：
   ```bash
   cd ~/Project/memory-system && git log -S'maxInvalidations' --format='%h %ad %s' -- src/dreaming/consolidate.ts
   ```
4. 查 dist 是否比源码新：
   ```bash
   ls -l dist/dreaming/consolidate.js src/dreaming/consolidate.ts
   ```
   dist 比修复提交旧，说明跑的是旧逻辑，修复没生效。
5. 判断是否真误杀：逐条看内容。同一事实还有存活副本 = 影响小；唯一事实被盖章 = 要恢复。

## 恢复

失效条目还在库里，清掉戳即可：

```js
const { MemoryStore } = require("/Users/edwin/Project/memory-system/dist/data/memory-store");
// 或在库上手写 update: where id = '<id>' → invalidAt = null
```

注意：失效满 7 天会被归档到 L3，恢复要在归档前做。

## 坑

- 别把「失效」叫「失败」：它不表示出错，只是作废。
- 别只看源码修了就以为线上好了：cron 跑的是 `dist/`，必须比对 dist 与 src 的时间/内容。
- 不要因为「大部分是重复件」就整批不恢复：逐条核对唯一事实。
