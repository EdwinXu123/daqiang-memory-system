# 检索不到内容时的分层排查（别先怀疑检索坏了）

2026-10-25 实战沉淀。场景：用户问「之前聊过 X 的内容是什么」，`ov.js search` 查不出来，
只返回「用户请求 X」这类空壳，或者干脆返回一堆调试元讨论。

**第一原则：先确认数据在不在，再怀疑检索。**
这次真实情况是**库里压根没有正文** —— 检索是正常工作的，调向量/BM25 参数完全没用。

## 三层往下挖

### 第 1 层：ov.js search（常规入口）

```bash
cd ~/Project/memory-system
node bin/ov.js search "关键词"
```

注意它依赖 oMLX embedding（`localhost:28789`，`bge-m3-mlx-4bit`）存活；embedding 挂了会静默推零向量。
输出里会打印本次有没有触发「路 B 即时晋级」，能看出命中的是 L1/L2 还是 L4 兜底。

### 第 2 层：直接查 L4 raw_fragments（原始碎片）

L4 是原始对话，比 L2 摘要接近真相得多。直接用 LanceDB 查，绕开摘要层：

```js
// /tmp/q.mjs —— 用项目自己的 node_modules 路径
import * as lancedb from '/Users/edwin/Project/memory-system/node_modules/@lancedb/lancedb/dist/index.js';
const db = await lancedb.connect('/Users/edwin/Project/memory-system/data/raw_fragments_db.lance');
const t = await db.openTable('raw_fragments');
const rows = await t.query().where("content LIKE '%关键词%'").limit(50).toArray();
for (const r of rows) {
  console.log(new Date(Number(r.timestamp)).toISOString(), r.sessionId, r.from);
  console.log(String(r.content).slice(0, 500));
}
await db.close?.();
```

**两个必踩的坑**：

1. **库路径**：连 `data/raw_fragments_db.lance`（整库根目录，9 张表都在里面），
   不要连 `data/raw_fragments.lance`（5-6 月的老壳，连错不报错但全程返回 0 行）。
   见 SKILL.md「库路径陷阱」。
2. **字段名大小写**：`where()` 里必须写 `"sessionId"`（带双引号）。
   写成小写 `sessionid` 会报
   `Schema error: No field named sessionid. Valid fields are id, content, embedding, "sessionId", ...`
   时间过滤用数字毫秒：`where(\`timestamp >= ${lo} AND timestamp <= ${hi}\`)`。

### 第 3 层：大强原始会话 jsonl（最原始、最可靠）

L4 碎片本身也可能是残缺的（见 `references/summary-granularity-qa-split.md`），
要拿完整对话就翻 OpenClaw 的 session 文件：

```bash
# main agent = 大强
ls -dt ~/.openclaw/agents/main/sessions/*.jsonl | head
find ~/.openclaw/agents/main/sessions -name "*.jsonl" \
     -newermt "2026-10-24 00:00" ! -newermt "2026-10-25 00:00"
```

用 Python 解析每行 JSON，取 `role` + `content`（content 可能是 string 或
`[{type:'text', text:'...'}]` 数组两种形态，都要处理），过滤含关键词的行。
`*.trajectory.jsonl` 是执行轨迹，消息正文在非 trajectory 的那个文件里。

**注意**：同一段内容在 L4 里可能被截断/去重，会话 jsonl 才是 ground truth。
涉及「助手当时到底怎么回答的」这类问题，直接进第 3 层，别在第 1、2 层反复试。

## 判定表

| 现象 | 结论 |
|---|---|
| L4 有完整问答，L2 只有空壳 | 摘要颗粒度问题 → `references/summary-granularity-qa-split.md` |
| L4 只有 user 半句，没 assistant | hook 入库阶段的问题，或碎片本身残缺 → 去第 3 层确认 |
| L4 和会话 jsonl 都没有 | 真的没存过（hook 没跑 / 会话被清理），不是检索问题 |
| L2 里全是「调试 XX 系统」的元讨论 | 元讨论把真内容挤掉了，见 SKILL.md「L2 垃圾记忆防护」 |
