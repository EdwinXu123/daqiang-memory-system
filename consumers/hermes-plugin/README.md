# daqiang memory provider（Hermes 侧）

Hermes 接入自建「大强记忆系统」的插件。

## 为什么放在这里

`~/.hermes/plugins/daqiang/` 是**用户插件目录**，`hermes update` 不会碰它。

> ⚠️ 历史教训：2026-10-25 升级到 v0.22.5 时，旧插件放在
> `~/.hermes/hermes-agent/plugins/memory/daqiang/`（git 仓库目录内、且是手工塞进去的、没登记），
> `hermes update` 做 `git reset --hard` 把它整个冲掉了，没有备份、没有安装记录，只能重建。
>
> **自定义插件永远放 `~/.hermes/plugins/<name>/`，不要放 `hermes-agent/` 里面。**

## 数据源

```
/Users/edwin/Project/memory-system/
├── DREAM_MEMORY.md          L1 热记忆（100 条，约 49KB）
├── data/raw_fragments_db.lance    L2/L3/L4 LanceDB 整库
└── bin/ov.js                CLI：add / search / stats
```

与大强（OpenClaw）**共用同一份库**。大强走 hook 直接调 `dist/index.js` 写入碎片，
本插件走 CLI 读写，两条路径互不干扰。

## 设计取舍（改动前务必看）

| 场景 | 走法 | 耗时 | 原因 |
|---|---|---|---|
| `prefetch`（每轮召回） | 直读 `DREAM_MEMORY.md` + 关键词打分 | **~10ms** | CLI 每次启动要初始化整个 LanceDB 并重建 L1，实测 5-10 秒，放每轮会拖死响应 |
| `memory_search` 工具 | `node bin/ov.js search` | **~6s** | 要完整四层语义检索（向量 + BM25 + MMR 重排），慢但准，用户主动等得起 |
| `sync_turn`（写） | 后台线程队列 → `node bin/ov.js add` | 不阻塞 | 串行写，队列满就丢，绝不影响对话 |

## 打分逻辑

- query 分词：英文 3+ 字母，中文 2-4 字滑窗
- 标签命中权重 5，正文命中权重 1（同一词多次出现最多加 1.5）
- 多词查询要求至少 2 个词命中或标签命中，否则返回空
  （否则「不存在」这种常见词会把不相干记忆全捞上来）

## 配置

```yaml
memory:
  provider: daqiang     # 改成 default / builtin / none 即退回内置记忆
```

改完需 `hermes gateway restart` 生效。

## 已知限制

- `prefetch` 只看 L1 那 100 条，老记忆要靠 `memory_search` 工具补
- CLI 的输出把日志和结果混在 stdout，靠 `^\[\d+\]` 正则区分结果行
- CLI 的搜索结果会被截断（`...` 结尾），要完整正文得查库
