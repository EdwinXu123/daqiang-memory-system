# L0/L1 摘要生成流程

## Dream Loop 整合流程（2026-08-24 更新）

```
consolidate() 流程:
1. summarizeFragments()       # 碎片 → 记忆
2. mergeMemories()            # 合并相似记忆
3. resolveContradictions()    # 矛盾检测
4. deduplicateMemories()      # 去重
5. scoreMemories()            # 评分
6. generateSummaries()        # ← 新增：生成 L0/L1 摘要
```

## L0/L1 摘要格式

### L0 (abstract)
- 一句话摘要，30字以内
- 目的：让 agent 快速判断记忆相关性
- 示例：`"使用 Agnes AI 作为主模型提供商"`

### L1 (overview)
- 核心信息概览，100字以内
- 保留关键细节：时间、人名、技术术语、命令路径
- 示例：`"2026-08-24 决定：使用 agnes-2.5-flash 作为主要文本模型，API base_url 为 https://apihub.agnes-ai.com/v1"`

## Prompt 设计

```
你是大哥（技术创业者）的记忆摘要助手。请为以下每条记忆生成：
1. abstract: 一句话摘要（30字以内，让人一眼知道这条记忆讲什么）
2. overview: 核心信息概览（100字以内，保留关键细节如时间、人名、技术术语）

要求:
- abstract 要简洁有力，包含核心关键词
- overview 要完整准确，不丢失关键信息
- 不要添加原始内容中没有的信息
```

## 实现细节

### consolidate.ts - generateSummaries()

```typescript
private async generateSummaries(memories: Memory[]): Promise<Memory[]> {
  // 只处理没有摘要的记忆
  const needSummary = memories.filter(m => !m.abstract);
  if (needSummary.length === 0) return memories;

  // 构建 prompt（带编号）
  const numberedText = needSummary.map((m, i) => `[${i}] ${m.content}`).join("\n---\n");
  const prompt = DREAM_PROMPTS.summarizeAbstract.replace("{memories}", numberedText);

  // 调用 LLM
  const response = await this.llmComplete(prompt, "abstract");
  const parsed = this.parseJson<{ summaries: Array<{ abstract: string; overview: string }> }>(response);

  // 更新摘要
  if (parsed?.summaries) {
    return memories.map(m => {
      const idx = needSummary.indexOf(m);
      if (idx >= 0 && parsed.summaries[idx]) {
        return { ...m, abstract: parsed.summaries[idx].abstract, overview: parsed.summaries[idx].overview };
      }
      return m;
    });
  }
  return memories;
}
```

### 错误处理
- LLM 调用失败时静默跳过，返回原样记忆
- 已存在摘要的记忆不会重复生成
- 支持批处理（一次生成多条摘要）

## 性能影响

- **额外 LLM 调用**: 每次 Dream Loop 多一次 summarizeAbstract 调用
- **Token 消耗**: 约 +100 tokens/条（输入）+ 150 tokens/条（输出）
- **延迟增加**: 约 +1-2秒（取决于 LLM 响应时间）
- **长期收益**: 检索时节省 50-80% token（不加载 L2）

## 后续优化

1. **缓存机制**: L0/L1 摘要生成结果可缓存，避免重复生成
2. **异步处理**: generateSummaries 可异步执行，不阻塞 Dream Loop 主流程
3. **增量更新**: 只更新变更的记忆，不重新生成所有摘要
