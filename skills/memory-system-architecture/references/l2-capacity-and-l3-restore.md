# L2 容量治理与 L3 回迁（源码核对）

核对日期：2026-12-16，对应 `src/dreaming/dreamloop.ts`、`src/dreaming/pruner.ts`、`src/system.ts`。

## L2 超限后谁被归档到 L3

- 触发：每轮做梦检查，`L2 > DREAM_L2_MAX_COUNT`（默认 2000）；单轮最多降级 `DREAM_L2_DEMOTE_BATCH`（默认 200）条。
- 排除项（永远不选）：`isPermanent`、`score > 5`、不满 30 天、90 天内被检索命中过（`recallCount>0` 且 `lastRecalledAt` 在窗口内）。
- 候选排序：分数低者先，同分最老者先。
- 近重复合并：选中集合内 cosine ≥ 0.92 **且** `isCoveredBy` 内容被覆盖才归并，每组留一条代表；合并后仍超限则代表也按低分/老顺序继续降级。
- 归档 = 先写 L3 再删 L2（复用原 id），不是直接删。

## 失效记忆的独立归档通道（Step 2.85）

- `invalidAt` 满 `DREAM_INVALID_GRACE_DAYS`（默认 7 天）即归档到 L3，不看分数/召回，`isPermanent` 除外。

## L3 → L2 自动回迁：存在

- `src/system.ts:439-445`：每次检索结束后，对**最终重排结果**里 `layer===3` 的条目调用 `restoreFromLayer3`。
- `src/system.ts:475-513`：L2 已有同 id 则跳过；否则写回 L2（保留原 score、`skipSemanticDedup: true`），再从 L3 删除，最后统一重建 L1。
- 只有进入最终结果的 L3 条目会回迁，候选池里没被选中的不会。

## 查代码的教训

- 判断「某功能有没有实现」不能只 grep 一个调用模式（如 `archiveStore\.`），要全库搜动作词（restore/promote/回迁）再下结论；我曾因此误报「L3→L2 恢复不存在」。
