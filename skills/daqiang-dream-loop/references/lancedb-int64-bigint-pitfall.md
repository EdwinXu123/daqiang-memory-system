# LanceDB Int64 → BigInt 坑（ProfileStore upsert 崩溃 / update 写入失败）

## 症状

dream 日志（`dream_events_*.csv` 或 cron 输出）出现：

```
[ProfileStore] upsert failed for preference/preference/xxx: Cannot mix BigInt and other types, use explicit conversions
[DreamLoop] ProfileStore 更新失败: Cannot mix BigInt and other types, use explicit conversions
```

事件提取（events 表）成功，但 events → profiles 同步整批失败，profile 层不更新。

另一种症状（写 update 时）：

```
Unsupported value type: bigint
```

## 根因

apache-arrow 的 `Int64` 列读出来是 JS **BigInt**，不是 number。
`profile.ts` 的 `upsert()` 更新分支直接做算术：

```ts
existing.evidence_count + 1        // BigInt + number → TypeError
now - existing.first_seen_at       // number - BigInt → TypeError
```

首次插入（add 分支）不读旧行，所以**只有“同一条 facet 第二次写入”才炸** —— 新库/新 key 永远测不出来。

第二个坑：`table.update({ where, values })` 的 values 会被序列化成 SQL（`@lancedb/lancedb` 的 `util.js` → `toSQL`），**它只认 number/string/boolean，不认 BigInt**。所以给 Int64 列更新 BigInt 值会抛 `Unsupported value type: bigint`（插入走 arrow，反而只收 BigInt）。

## 修复模式

读出 Int64 列时统一 `Number()` 归一化，不要在下游做 BigInt 算术：

```ts
const r = rows[0];
return { ...r, evidence_count: Number(r.evidence_count ?? 1),
         first_seen_at: Number(r.first_seen_at ?? 0),
         last_seen_at:  Number(r.last_seen_at ?? 0) };
```

同时修对象映射层（`_parseFacets`: `evidenceCount: Number(...)`）。

update 时 Int64 列传 number：

```ts
await table.update({ where, values: { dream_retry_after: Number(retryAfter), dream_attempts: n } }); // 不要 BigInt(...)
```

## 自检清单

改任何 store 后，必须验证**更新分支**，不能只测插入：

```js
await profileStore.upsert(facetA);                    // 插入
await profileStore.upsert({...facetA, confidence:0.8});// 更新 ← 崩在这里
getByKey 查 evidenceCount 应为 2 且 typeof = 'number'
```

## 同类隐患扫描

```bash
grep -rn "Int64" src/data/*.ts
grep -rn "Number(r\.\|Number(row\." src/data/*.ts   # 已归一化的地方
```

已确认正常：fragments.timestamp（parseFragments 里 Number）、events.created_at（Number）。
其他用 Float64/Float32 存时间戳的表不受影响（读出来就是 number）。
