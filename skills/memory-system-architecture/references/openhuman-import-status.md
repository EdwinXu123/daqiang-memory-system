# OpenHuman/Hivemind 借鉴改造方案 - 当前状态

> 源自 `docs/OPENHUMAN_IMPORT.md`（该文件已不在仓库里），最后更新 2026-07-14，2026-12-19 复核。

## 已完成模块（7/8）

### Fragment TTL (模块 0)
- **文件**: `src/data/fragments.ts`, `src/dreaming/dreamloop.ts`
- **实现**: `isExpired` 字段 + `getExpiredCandidates()` + `markExpired()` + DreamLoop Step 2 集成
- **规则**: dreamed=true AND timestamp < now-180d AND recallCount==0 → expired
- **豁免**: promoted to memory / recallCount>0 / 含关键词

### SafetyModule (模块 1) ✅
- **文件**: `src/utils/safety.ts`
- **集成**: `fragments.ts` + `memory-store.ts` — 所有写入前调用 `safety.sanitizeContent()`
- **模式**: 10种 secret 正则（GitHub PAT, OpenAI Key, Bearer Token, AWS Key, DB连接串等）

### Query Rewriting (模块 2) ✅
- **文件**: `src/retrieval/query-rewriter.ts`
- **集成**: `src/retrieval/hybrid.ts` — retrieve() 中先 rewrite 再检索
- **策略**: 去口语化(6条) + 同义词替换(30+映射) + 停用词过滤 + 关键词提取

### ProfileStore (模块 3) ✅
- **文件**: `src/data/profile.ts`
- **LanceDB表**: `profiles` (facet_type/key/value/confidence/evidence_count/stability/state/user_state/timestamps)
- **核心方法**: upsert(up, batch, getByType, getActive, getAll, getByKey, setUserState, pruneBelowStability, renderContext, extractFacetsFromMemory)
- **稳定性**: evidence_score * 0.6 + time_score * 0.4, 30天稳定

### EventStore (模块 4) ✅
- **文件**: `src/data/event-store.ts`
- **LanceDB表**: `events` (event_type/content/subject/timestamp_ref/confidence/source_fragment_ids_json/created_at)
- **事件类型**: fact, decision, commitment, preference, question, foresight
- **去重**: eventType + content前80字符 hash

### EventExtractor (模块 5) ✅
- **文件**: `src/dreaming/event-extractor.ts`
- **集成**: MemorySystem `extractEventsFromFragments(fragmentIds)` 动态加载

### Skillify (模块 6) ❌ 已退役
- 大哥确认不要这个功能，`src/dreaming/skill-extractor.ts` 及其测试已删除。
- skills 表与 SkillStore 仍在，服务于检索的 `target_type=skill`。

## 已决定不做

| 模块 | 决定 |
|------|------|
| Goal/KPI Tracking | **不做**（2026-12-19 大哥拍板）。别把它当成待办再提。 |
| GraphStore | 暂缓：存储膨胀风险高，实体消歧复杂 |
| ConversationSegmenter | 暂缓：SessionSummarizer 已覆盖 |
