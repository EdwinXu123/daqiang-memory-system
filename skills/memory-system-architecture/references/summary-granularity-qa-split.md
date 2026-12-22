# 摘要颗粒度缺陷：一问一答被拆成两条碎片

2026-10-25 定位。**状态：已查明根因，尚未修复。**

## 症状

用户问「之前聊过 X 的**内容**是什么」查不到；`ov.js search` 只返回
「用户请求 X」这类空壳，助手当时的回答完全不在 L2/L3。

实证：大哥让大强讲笑话，事后翻 L2 关于「笑话」的全部 6 条记忆 ——
5 条是调试检索系统时的元讨论，唯一一条真实记录是：

```
[2026-10-25] score=5  用户请求讲笑话。
```

两段笑话正文（`Oct 31 == Dec 25` 八进制梗 + 拿大强强子改 memory-system 开涮的定制版）
一个字都没留下。最后是翻 `~/.openclaw/agents/main/sessions/*.jsonl` 原始会话才捞回来的。

## 根因链（三层，缺一不可）

### 1. 入库就拆开了

`~/.openclaw/workspace/hooks/save-fragment/handler.js:158-185` 逐条消息入库：

```js
if (msg.role === "user")      { ... await saveFragment(content, "user", ...) }
else if (msg.role === "assistant") { ... await saveFragment(content, "assistant", ...) }
```

一问一答 = 两条独立碎片。`from` 字段存的是**角色**（`from: role`）。

### 2. 路 B（检索命中即时晋级）单条摘要

`src/system.ts:512 promoteFragmentFromLayer4()` 只拿到一条碎片。
纯 user 碎片的信息量等于「他问了个问题」，喂给 LLM 的 prompt 是
「请从对话片段中提炼核心信息，保留关键事实/决策/偏好，去除寒暄和废话」——
输出必然退化成 `{"content": "用户请求讲笑话。"}`，剥壳后就是那 6 个字。

### 3. 路 A（凌晨批量做梦）语义错位 —— 最隐蔽的一层

`src/dreaming/consolidate.ts:163 summarizeFragments()` 虽然批量喂碎片、每条带
`[时间] [来源]`，但 `src/dreaming/prompts.ts:68` 写的是：

> 碎片按 [时间] [来源] 标注，**不同来源表示不同对话，不要跨对话合并内容**。

`from` 是 `user` / `assistant`，是**角色不是对话**。模型照指令执行，
就把「大哥问」和「大强答」当成两场不同对话，坚决不合并 → 答案被当成另一场对话丢掉。

**这是典型的字段语义与提示词描述不一致**：字段名叫 `from`（来源），存的是 role（角色），
prompt 按「来源=对话」解释它。改提示词措辞就能先止血，但要彻底修得加配对层。

## 修法方向（引入「对话轮次」层）

1. **新增** `src/utils/conversation-context.ts`
   - `pairFragments(fragments)` — 同 session、时间相邻（≤2 分钟）的 user/assistant 配成一轮
   - `renderTurn(turn)` — 渲染成「问 + 答」自然语言
2. `consolidate.ts:summarizeFragments` — 喂 LLM 前先配对，按轮次拼文本
3. `system.ts:promoteFragmentFromLayer4` — 单条晋级时反查同会话相邻碎片补齐再摘要
   （`FragmentStore.getBySessionId(sessionId)` 已存在，见 `src/data/fragments.ts:246`）
4. `prompts.ts:68` — `[来源]` 改成 `[角色]`，并明确
   「同一时段的问与答属于一轮对话，必须合并理解，不要拆成两件事」

## 边界

- **只影响以后写入的**，历史数据一条不动，不用重跑 Dream
- 摘要是记忆写入的核心路径，出问题影响所有新记忆 → 动手前先 git 提交建还原点
- 改完要观察一两天，确认摘要质量没跑偏（对比同一场对话改前改后的 L2 内容）

## 副产品：查历史内容别只信记忆系统

确认内容有没有真的存下来，走
`references/retrieval-when-search-misses.md` 的三层排查
（ov.js search → L4 raw_fragments → OpenClaw session jsonl）。
这次就是靠第 3 层才拿到答案的。
